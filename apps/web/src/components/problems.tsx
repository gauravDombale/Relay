import type { Problem } from '../api/client.ts';

/** Each problem with its place. `onOpen` leads to the place, if the page can show it. */
export function Problems(props: {
  readonly problems: readonly Problem[];
  readonly nameOf: (path: string) => string;
  readonly onOpen?: (path: string) => (() => void) | undefined;
}) {
  const { problems, nameOf, onOpen } = props;
  if (problems.length === 0) return null;
  return (
    <ul className="problems" aria-label="Problems">
      {problems.map(({ path, message }, index) => {
        const open = onOpen?.(path);
        const name = nameOf(path);
        return (
          <li key={index}>
            {open !== undefined ? (
              <button type="button" className="link" onClick={open}>
                {name}
              </button>
            ) : (
              name !== '' && <strong>{name}</strong>
            )}{' '}
            {message}
          </li>
        );
      })}
    </ul>
  );
}
