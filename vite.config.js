import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-node';
import { defineConfig } from 'vite';

// SvelteKit is hooked's HTTP server: the /api/* routes (src/routes/api) and, through
// src/hooks.server.js, the web app built from desktop/. `npm run dev` serves both with server
// reloads, in one process.
export default defineConfig({
  plugins: [
    // A long-running Node server: the SSE stream, the fs watchers and the sessions driven through the
    // Agent SDK all live in this process.
    // HOOKED_BUILD_OUT lets hooked-launcher (desktop/launcher) build next to the running service's
    // `build/` and swap the folders only once the build succeeded.
    sveltekit({ adapter: adapter({ out: process.env.HOOKED_BUILD_OUT || 'build' }) }),
  ],
  server: {
    allowedHosts: true,
  },
});
