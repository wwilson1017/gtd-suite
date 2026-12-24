import { Fragment, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';

/** Its page, mounted afresh for each address. React Router keeps one element mounted when
 * only the id changes, so without this an edit open on one record, and its pending save,
 * carry over onto the next one. */
export function Keyed({ children }: { children: ReactNode }) {
  return <Fragment key={JSON.stringify(useParams())}>{children}</Fragment>;
}
