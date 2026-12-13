/**
 * Switchable modules (Organization Settings > Modules). Sales, Registers and the Audit log are
 * always on. Switching a module off hides it from everyone and blocks its endpoints; nothing
 * is deleted, and switching it back on restores everything.
 */
export const MODULE_KEYS = ['inventory', 'customers', 'credit', 'deliveries', 'insights', 'orders'] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

/** A module needs these to be on. */
export const MODULE_DEPENDENCIES: Record<ModuleKey, ModuleKey[]> = {
  inventory: [],
  customers: [],
  credit: ['customers'], // credit is owed by a customer
  deliveries: [],
  insights: [],
  orders: ['customers'], // an order is for a customer
};

export interface ModuleChange {
  enabled: ModuleKey[];
  /** Modules switched off because something they depend on was switched off. */
  alsoDisabled: ModuleKey[];
  /** Requested modules that can't be on because a dependency is off. */
  blocked: { module: ModuleKey; needs: ModuleKey[] }[];
}

/** Applies dependencies to a requested set: dependents of anything off are switched off too. */
export function resolveModules(requested: readonly string[]): ModuleChange {
  const wanted = new Set(requested.filter((m): m is ModuleKey => (MODULE_KEYS as readonly string[]).includes(m)));
  const blocked: ModuleChange['blocked'] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const m of [...wanted]) {
      const missing = MODULE_DEPENDENCIES[m].filter((d) => !wanted.has(d));
      if (missing.length > 0) {
        wanted.delete(m);
        blocked.push({ module: m, needs: missing });
        changed = true;
      }
    }
  }
  return { enabled: MODULE_KEYS.filter((m) => wanted.has(m)), alsoDisabled: blocked.map((b) => b.module), blocked };
}
