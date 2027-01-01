import type { IncomingHttpHeaders } from 'node:http';

export const folder: string;
export const port: number;
export const address: { readonly relay: URL; readonly provider: URL };
export function liveColour(): Promise<'blue' | 'green'>;
export interface StagingAnswer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}
export function fetchStaging(
  target: string,
  options?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    /** Called with everything received so far. The second value ends the request. */
    readonly onText?: (text: string, stop: () => void) => void;
  },
): Promise<StagingAnswer>;
