declare module 'turndown' {
  export interface Rule {
    filter: string | string[];
    replacement(content: string, node: HTMLElement): string;
  }

  export default class TurndownService {
    constructor(options?: { headingStyle?: 'setext' | 'atx'; codeBlockStyle?: 'indented' | 'fenced' });
    use(plugin: (service: TurndownService) => void): this;
    remove(filter: string | string[]): this;
    addRule(key: string, rule: Rule): this;
    turndown(input: string): string;
  }
}

declare module '@joplin/turndown-plugin-gfm' {
  import type TurndownService from 'turndown';

  export function gfm(service: TurndownService): void;
}
