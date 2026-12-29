/** The API's own format. Anything else in an address is a page that does not exist. */
export const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/** A version from an address, or undefined for the latest. */
export const readVersion = (value: string | string[] | undefined): number | undefined =>
  typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;
