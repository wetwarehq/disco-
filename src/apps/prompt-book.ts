import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime } from '../fleet/config.js';
import { appHash, publishApp } from './publish.js';

export function promptBookHtml(id: string, token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>Open prompts</title>
  <style>
    :root{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#f5f5f7;background:#111318}
    *{box-sizing:border-box}
    body{margin:0;padding:20px;min-height:100dvh}
    main{max-width:760px;margin:0 auto}
    header{padding:8px 2px 18px}
    h1{font-size:1.45rem;margin:0 0 6px}
    header p{color:#aeb4c2;margin:0}
    #message{min-height:1.5em;color:#f2c879;margin:0 2px 12px}
    #cards{display:grid;gap:12px}
    article{background:#1c2029;border:1px solid #303644;border-radius:14px;padding:16px}
    article p{line-height:1.5;margin:0 0 14px;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
    .actions{display:flex;flex-wrap:wrap;gap:8px}
    button{min-height:42px;border:0;border-radius:9px;padding:0 16px;background:#7885ff;color:#10121a;font:600 1rem system-ui,sans-serif;cursor:pointer}
    .video-button{background:#a8e6cf}
    button:disabled{opacity:.55;cursor:wait}
    .spinner{display:inline-block;width:14px;height:14px;margin-right:7px;border:2px solid #10121a55;border-top-color:#10121a;border-radius:50%;vertical-align:-2px;animation:spin .7s linear infinite}
    video{display:block;width:100%;height:auto;max-height:70vh;object-fit:contain;border-radius:10px;margin-top:14px;background:#101116}
    .video-status{color:#aeb4c2;margin:12px 0 0}
    [hidden]{display:none!important}
    @keyframes spin{to{transform:rotate(360deg)}}
    @media(min-width:640px){body{padding:32px}header{padding-bottom:22px}h1{font-size:1.7rem}}
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Open prompts</h1>
      <p id="remaining" aria-live="polite">Loading prompt book…</p>
    </header>
    <p id="message" role="status" aria-live="polite"></p>
    <section id="cards" aria-label="Prompt cards"></section>
  </main>
  <script>
    const bookId=${JSON.stringify(id)};
    const bookToken=${JSON.stringify(token)};
    const base='/api/books/'+encodeURIComponent(bookId);
    const cards=document.querySelector('#cards');
    const message=document.querySelector('#message');
    const remaining=document.querySelector('#remaining');
    const tokenHeaders={'x-book-token':bookToken};
    let videosRemaining=1;
    let videoRunning=false;
    const videoErrors={
      409:'A video is already in progress for this book. Try again shortly.',
      410:'This prompt book has expired.',
      429:'No clip remains for this book.',
      503:'Video generation is busy. Try again shortly.'
    };
    function updateVideoButtons(){
      document.querySelectorAll('.video-button').forEach(button=>{button.disabled=videoRunning||videosRemaining===0});
    }
    function updateRemaining(clipCount=videosRemaining){
      videosRemaining=clipCount;
      remaining.textContent=videosRemaining+' clip remaining';
      updateVideoButtons();
    }
    function updateVideoRemaining(count){
      videosRemaining=count;
      remaining.textContent=videosRemaining+' clip remaining';
      updateVideoButtons();
    }
    function setVideoRunning(running){
      videoRunning=running;
      updateVideoButtons();
    }
    function showVideo(card,result){
      let player=card.querySelector('video');
      if(!player){
        player=document.createElement('video');
        player.controls=true;
        player.playsInline=true;
        player.preload='metadata';
        card.append(player);
      }
      player.src=result.url;
      card.querySelector('.video-status').textContent='Model: '+result.model;
    }
    async function pollVideo(card){
      const status=card.querySelector('.video-status');
      const deadline=Date.now()+15*60*1000;
      while(Date.now()<deadline){
        await new Promise(resolve=>setTimeout(resolve,5000));
        let response;
        try{
          response=await fetch(base+'/video',{headers:tokenHeaders});
        }catch{
          status.textContent='Could not check video status. Refresh to resume checking.';
          return;
        }
        if(!response.ok){
          status.textContent=videoErrors[response.status]||'Could not check video status.';
          if(response.status===410) document.querySelectorAll('button').forEach(button=>{button.disabled=true});
          else setVideoRunning(false);
          return;
        }
        let result;
        try{
          result=await response.json();
        }catch{
          status.textContent='Could not check video status. Refresh to resume checking.';
          return;
        }
        updateVideoRemaining(result.remaining);
        if(result.status==='done'){
          setVideoRunning(false);
          updateVideoRemaining(0);
          showVideo(card,result);
          return;
        }
        if(result.status==='failed'){
          setVideoRunning(false);
          status.textContent=result.error||'Video generation failed. Try again.';
          return;
        }
        if(result.status!=='running'){
          setVideoRunning(false);
          status.textContent='Could not find video status. Try again.';
          return;
        }
      }
      status.textContent='Video is taking longer than expected. Refresh to resume checking.';
    }
    function cardFor(prompt,index,medium){
      const card=document.createElement('article');
      const text=document.createElement('p');
      text.textContent=prompt;
      const copyButton=document.createElement('button');
      copyButton.type='button';
      copyButton.className='copy-button';
      copyButton.textContent='Copy';
      copyButton.addEventListener('click',async()=>{
        message.textContent='';
        try{
          if(!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
          await navigator.clipboard.writeText(prompt);
          copyButton.textContent='Copied';
          setTimeout(()=>{if(copyButton.isConnected&&copyButton.textContent==='Copied')copyButton.textContent='Copy'},1500);
        }catch{
          const range=document.createRange();
          range.selectNodeContents(text);
          const selection=window.getSelection();
          if(selection){
            selection.removeAllRanges();
            selection.addRange(range);
          }
          message.textContent='Press and hold the prompt to copy it.';
        }
      });
      const videoButton=document.createElement('button');
      videoButton.type='button';
      videoButton.className='video-button';
      videoButton.textContent='Video';
      const actions=document.createElement('div');
      actions.className='actions';
      if(medium==='video') actions.append(videoButton,copyButton);
      else actions.append(copyButton,videoButton);
      const videoStatus=document.createElement('p');
      videoStatus.className='video-status';
      videoStatus.setAttribute('role','status');
      videoStatus.setAttribute('aria-live','polite');
      videoButton.addEventListener('click',async()=>{
        videoStatus.textContent='Making video… (a few minutes)';
        setVideoRunning(true);
        try{
          const response=await fetch(base+'/video',{
            method:'POST',
            headers:{...tokenHeaders,'content-type':'application/json'},
            body:JSON.stringify({index})
          });
          if(!response.ok){
            videoStatus.textContent=videoErrors[response.status]||'The video could not be started.';
            if(response.status===429) updateVideoRemaining(0);
            setVideoRunning(false);
            if(response.status===410) document.querySelectorAll('button').forEach(candidate=>{candidate.disabled=true});
            return;
          }
          await pollVideo(card);
        }catch{
          videoStatus.textContent='Video generation failed. Try again.';
          setVideoRunning(false);
        }
      });
      card.append(text,actions,videoStatus);
      return card;
    }
    async function load(){
      try{
        const response=await fetch(base,{headers:tokenHeaders});
        if(response.status===410){remaining.textContent='This prompt book has expired.';return}
        if(!response.ok) throw new Error('load failed');
        const book=await response.json();
        const cardElements=[];
        book.prompts.forEach((prompt,index)=>{
          const card=cardFor(prompt,index,book.medium);
          cardElements.push(card);
          cards.append(card);
        });
        updateRemaining(book.videosRemaining);
        const video=book.video||{};
        if(Number.isInteger(video.index)&&cardElements[video.index]){
          const card=cardElements[video.index];
          if(video.status==='running'){
            card.querySelector('.video-status').textContent='Making video… (a few minutes)';
            setVideoRunning(true);
            void pollVideo(card);
          }else if(video.status==='done'&&video.url){
            showVideo(card,video);
          }else if(video.status==='failed'){
            card.querySelector('.video-status').textContent=video.error||'Video generation failed. Try again.';
          }
        }
      }catch{
        remaining.textContent='Could not load prompts. Refresh to try again.';
      }
    }
    load();
  </script>
</body>
</html>`;
}

export async function publishPromptBook(
  rt: Runtime,
  book: { id: string; token: string },
): Promise<{ id: string; url: string }> {
  const dir = mkdtempSync(join(rt.dataDir, 'prompt-book-'));
  try {
    writeFileSync(join(dir, 'index.html'), promptBookHtml(book.id, book.token));
    const hash = appHash(dir);
    if (!hash) throw new Error('prompt book app is missing index.html');
    return await publishApp(rt, 'prompts', dir, hash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
