import { useLocationSearch } from '../../lib/url-state';
import { executionFilterParams } from './filters';

// Only the list view travels between runs and the list. A tab, a log step
// or the Run settings dialog belongs to the page that opened it.
const LIST_PARAMS = new Set([
  ...Object.keys(executionFilterParams({})),
  'q',
  'range',
  'page',
  'pageSize',
]);

export function useExecutionLink() {
  const params = useLocationSearch();
  const query = new URLSearchParams(
    [...params].filter(([key]) => LIST_PARAMS.has(key)),
  ).toString();
  return (href: string) =>
    query ? `${href}${href.includes('?') ? '&' : '?'}${query}` : href;
}
