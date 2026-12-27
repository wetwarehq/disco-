/// <reference path="../worker-configuration.d.ts" />

import { handle } from './handler.js';
export { NotebookRoom } from './notebook-room.js';

export default {
  fetch(request: Request, env: CloudflareBindings): Promise<Response> {
    return handle(request, env);
  },
} satisfies ExportedHandler<CloudflareBindings>;
