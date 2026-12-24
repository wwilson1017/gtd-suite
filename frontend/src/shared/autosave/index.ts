// Save as you go. Editors keep their draft in the shared draft store (`useDraft`): a field
// saves when it is left, a pause or a pick sends what the editor names, and leaving the
// screen saves the rest. `SaveStatus` renders the ambient line and is the surface's one
// `aria-live`.
export { SaveStatus } from './SaveStatus';
// `SaveStatusProps` stays internal: no consumer annotates with it, and an export nobody
// imports reads as proven API. Promote it when one does.
export type { AutoSaveStatus } from './types';
