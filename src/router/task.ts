export type Task = 'conversation' | 'planning' | 'engineering' | 'simulation' | 'representation';

const CODE_FILENAME =
  /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|py|rs|go|sh|html|css|json|toml|yaml|yml|sql)\b/i;
const CODE_FILENAME_GLOBAL = new RegExp(CODE_FILENAME.source, 'gi');
const FRONTEND_FILENAME = /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_.-]+\.(?:html|css)\b/i;
const THREE_JS_TERMS = /\bthree\.js\b|\bthreejs\b/i;
const ENGINEERING_TERMS =
  /\b(?:code|coding|build|implement|refactor|debug|bug|fix|function|class|script|compile|tests?|deploy|typescript|javascript|python|rust|api|endpoint|repo|commit|pr|stack\s+trace|error|regex)\b/i;
const SIMULATION_TERMS =
  /\b(?:worlds?|3d|three\.js|threejs|webgl|webgpu|games?|simulation|simulate|physics|shaders?|canvas|interactive|multiplayer|apps?|webapps?|pages?|html|css|landing|websites?|sites?|frontend|static)\b/i;
const REPRESENTATION_TERMS =
  /\b(?:poster|slides|diagram|illustration|videos?|animation|anime|photoreal|pseudoreal|films?|clips?)\b/i;
const PLANNING_TERMS =
  /\b(?:plans?|planning|roadmaps?|strategy|strategi[sz]e|architecture|architect|specs?|specification|proposals?|propose|trade-?offs?|prioriti[sz]e|priorities|milestones?|rfc|decide|decision)\b/i;

export function taskOf(text: string): Task {
  const withoutCodeFilenames = text.replace(CODE_FILENAME_GLOBAL, ' ');
  if (FRONTEND_FILENAME.test(text) || THREE_JS_TERMS.test(text) || SIMULATION_TERMS.test(withoutCodeFilenames)) {
    return 'simulation';
  }
  if (REPRESENTATION_TERMS.test(withoutCodeFilenames)) return 'representation';
  if (PLANNING_TERMS.test(withoutCodeFilenames)) return 'planning';
  if (
    text.includes('```') ||
    /`[^`\n]+`/.test(text) ||
    CODE_FILENAME.test(text) ||
    ENGINEERING_TERMS.test(text)
  ) {
    return 'engineering';
  }
  return 'conversation';
}
