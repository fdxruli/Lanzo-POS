import { createClient } from 'jsr:@supabase/supabase-js@2';
import { createAuthorizeImageUploadHandler } from './handler.mjs';

const handleRequest = createAuthorizeImageUploadHandler({
  getEnv: (name) => Deno.env.get(name),
  createClient
});

Deno.serve(handleRequest);
