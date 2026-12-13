import { expect, it } from 'vitest';
import { checkContract } from '../scripts/check-upstream-schemas.mjs';

it('detects removed operations and response fields in a valid OpenAPI document', () => {
  const baseline = { operations: { '/apps': ['get', 'post'] }, fields: { App: ['id', 'name'] } };
  expect(checkContract({
    paths: { '/apps': { get: {} } },
    components: { schemas: { App: { properties: { id: {} } } } },
  }, baseline)).toEqual(['POST /apps', 'App.name']);
  expect(checkContract({ paths: {} }, baseline)).toHaveLength(4);
});
