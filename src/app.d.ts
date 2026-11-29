// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
  namespace App {
    // interface Error {}
    interface Locals {
      // Who sent the request (server/auth.js), null when anonymous.
      principal: { kind: 'user' | 'device' | 'node'; id: string; scopes: string[]; name?: string; via?: 'cookie' | 'bearer' } | null;
    }
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
