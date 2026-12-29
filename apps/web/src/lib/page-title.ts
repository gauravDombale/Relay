import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isUuid } from './ids.ts';

type Ids = Readonly<Record<string, string>>;

/**
 * The title of a page, with the end of the ID if the page is about one thing. Checks the address
 * as well, because a page that does not exist needs another title.
 */
export async function titleOf<T extends Ids>(
  title: string,
  params: Promise<T>,
  about?: keyof T,
): Promise<Metadata> {
  const ids = await params;
  if (!Object.values(ids).every(isUuid)) notFound();
  return { title: about === undefined ? title : `${title} ${ids[about]?.slice(-8) ?? ''}` };
}
