import type { ItemType } from '../../database/database.types';

/** What each item type means by default (the owner can still change the switches). */
export const TYPE_DEFAULTS: Record<ItemType, { sellable: boolean; purchasable: boolean; tracksStock: boolean }> = {
  raw_material: { sellable: false, purchasable: true, tracksStock: true },
  intermediate: { sellable: false, purchasable: false, tracksStock: true },
  finished: { sellable: true, purchasable: false, tracksStock: true },
  resale: { sellable: true, purchasable: true, tracksStock: true },
  returnable: { sellable: true, purchasable: true, tracksStock: true },
  service: { sellable: true, purchasable: false, tracksStock: false },
};
