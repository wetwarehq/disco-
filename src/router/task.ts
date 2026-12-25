export type Task = 'research' | 'engineering';

const CODE_FILENAME =
  /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|py|rs|go|sh|html|css|json|toml|yaml|yml|sql)\b/i;
const ENGINEERING_TERMS =
  /\b(?:code|coding|build|implement|refactor|debug|bug|fix|function|class|script|compile|tests?|deploy|typescript|javascript|python|rust|api|endpoint|repo|commit|pr|stack\s+trace|error|regex|app|page|html)\b/i;

export function taskOf(text: string): Task {
  if (
    text.includes('```') ||
    /`[^`\n]+`/.test(text) ||
    CODE_FILENAME.test(text) ||
    /public-app/i.test(text) ||
    ENGINEERING_TERMS.test(text)
  ) {
    return 'engineering';
  }
  return 'research';
}
