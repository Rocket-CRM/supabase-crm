export function getMemberJwtSecret(): string | undefined {
  return Deno.env.get('SUPABASE_JWT_SECRET') || Deno.env.get('JWT_SECRET');
}
