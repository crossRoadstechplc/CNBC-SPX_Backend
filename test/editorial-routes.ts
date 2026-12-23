/** Every admin address in src/editorial-admin.ts, for checking who may use them. */
const id = '99999999-9999-4999-8999-999999999999';
export const EDITORIAL_ADMIN_ROUTES: [string, string, unknown?][] = [
  ['GET', '/api/admin/articles'], ['GET', `/api/admin/articles/${id}`], ['POST', '/api/admin/articles', {}],
  ['PATCH', `/api/admin/articles/${id}`, {}], ['DELETE', `/api/admin/articles/${id}`],
  ['PUT', '/api/admin/explainers/order', { level: 'basics', articleIds: [] }],
  ['GET', '/api/admin/topics'], ['PATCH', '/api/admin/topics/markets', { name: 'hacked' }],
  ['GET', '/api/admin/writers'], ['POST', '/api/admin/writers', {}], ['PUT', `/api/admin/writers/${id}`, {}], ['DELETE', `/api/admin/writers/${id}`],
  ['POST', '/api/admin/terms', {}], ['PUT', `/api/admin/terms/${id}`, {}], ['DELETE', `/api/admin/terms/${id}`],
  ['GET', '/api/admin/figures'], ['POST', '/api/admin/figures', {}], ['PUT', `/api/admin/figures/${id}`, {}], ['DELETE', `/api/admin/figures/${id}`],
  ['POST', `/api/admin/figures/${id}/values`, {}], ['DELETE', `/api/admin/figure-values/${id}`],
  ['GET', '/api/admin/homepage'], ['PUT', '/api/admin/homepage/draft', {}], ['GET', '/api/admin/homepage/preview'], ['POST', '/api/admin/homepage/publish'],
  ['GET', '/api/admin/samples'], ['DELETE', '/api/admin/samples'],
];
