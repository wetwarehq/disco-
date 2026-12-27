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
    article p{line-height:1.5;margin:0 0 14px;overflow-wrap:anywhere}
    button{min-height:42px;border:0;border-radius:9px;padding:0 16px;background:#7885ff;color:#10121a;font:600 1rem system-ui,sans-serif;cursor:pointer}
    button:disabled{opacity:.55;cursor:wait}
    .spinner{display:inline-block;width:14px;height:14px;margin-right:7px;border:2px solid #10121a55;border-top-color:#10121a;border-radius:50%;vertical-align:-2px;animation:spin .7s linear infinite}
    img{display:block;width:100%;height:auto;max-height:70vh;object-fit:contain;border-radius:10px;margin-top:14px;background:#101116}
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
    <section id="cards" aria-label="Image prompts"></section>
  </main>
  <script>
    const bookId=${JSON.stringify(id)};
    const bookToken=${JSON.stringify(token)};
    const base='/api/books/'+encodeURIComponent(bookId);
    const cards=document.querySelector('#cards');
    const message=document.querySelector('#message');
    const remaining=document.querySelector('#remaining');
    const tokenHeaders={'x-book-token':bookToken};
    const renderErrors={
      409:'A render is already in progress for this book. Try again shortly.',
      410:'This prompt book has expired.',
      429:'No renders remain for this book.',
      502:'Image rendering failed. Try again.'
    };
    function updateRemaining(count){
      remaining.textContent=count+' render'+(count===1?'':'s')+' remaining';
      if(count===0) document.querySelectorAll('button').forEach(button=>{button.disabled=true});
    }
    function cardFor(prompt,index){
      const card=document.createElement('article');
      const text=document.createElement('p');
      text.textContent=prompt;
      const button=document.createElement('button');
      button.type='button';
      button.textContent='Render';
      const image=document.createElement('img');
      image.alt='Rendered image for prompt '+(index+1);
      image.hidden=true;
      button.addEventListener('click',async()=>{
        message.textContent='';
        button.disabled=true;
        button.innerHTML='<span class="spinner" aria-hidden="true"></span>Rendering…';
        try{
          const response=await fetch(base+'/render',{
            method:'POST',
            headers:{...tokenHeaders,'content-type':'application/json'},
            body:JSON.stringify({index})
          });
          if(!response.ok){
            message.textContent=renderErrors[response.status]||'The image could not be rendered.';
            if(response.status===410||response.status===429){
              document.querySelectorAll('button').forEach(candidate=>{candidate.disabled=true});
              if(response.status===429) updateRemaining(0);
            }else button.disabled=false;
            return;
          }
          const result=await response.json();
          image.src=result.image;
          image.hidden=false;
          updateRemaining(result.remaining);
          if(result.posted===false) message.textContent="Rendered here, but couldn't post it to the channel.";
        }catch{
          message.textContent='The image could not be rendered. Try again.';
          button.disabled=false;
        }finally{
          button.textContent='Render';
          if(!image.hidden) button.disabled=true;
        }
      });
      card.append(text,button,image);
      return card;
    }
    async function load(){
      try{
        const response=await fetch(base,{headers:tokenHeaders});
        if(response.status===410){remaining.textContent='This prompt book has expired.';return}
        if(!response.ok) throw new Error('load failed');
        const book=await response.json();
        updateRemaining(book.remaining);
        book.prompts.forEach((prompt,index)=>cards.append(cardFor(prompt,index)));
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
