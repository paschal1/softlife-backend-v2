import { resolveModules } from './modules';

describe('resolveModules', () => {
  it('keeps a valid set as it is, in a stable order', () => {
    expect(resolveModules(['insights', 'customers', 'credit']).enabled).toEqual(['customers', 'credit', 'insights']);
  });

  it('switches credit off when customers is off', () => {
    const r = resolveModules(['credit', 'deliveries']);
    expect(r.enabled).toEqual(['deliveries']);
    expect(r.blocked).toEqual([{ module: 'credit', needs: ['customers'] }]);
  });

  it('ignores unknown and always-on names', () => {
    expect(resolveModules(['sales', 'audit', 'nonsense', 'inventory']).enabled).toEqual(['inventory']);
  });
});
