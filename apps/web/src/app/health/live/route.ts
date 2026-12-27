import { connection } from 'next/server';

/** For the container's health check. It says nothing about the API. */
export async function GET(): Promise<Response> {
  await connection();
  return Response.json({ status: 'live' }, { headers: { 'cache-control': 'no-store' } });
}
