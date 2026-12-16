import { createClient } from 'jsr:@supabase/supabase-js@2';
import { createManageImageUploadLifecycleHandler } from './handler.mjs';

const handleRequest = createManageImageUploadLifecycleHandler({
  getEnv: (name) => Deno.env.get(name),
  createClient
});

Deno.serve(handleRequest);
