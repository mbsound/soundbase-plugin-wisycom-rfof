// Device classes for the families that are not run from a parameter table.
// models.js names one of these in a model's `driver`; a model without one is
// table-driven (driver/datalist/table-device.js).

import { TableDevice } from './datalist/table-device.js';
import { MflOverview } from './netv2/mfl/index.js';
import { MatfCard } from './datalist/matf-card.js';
import { Bflx2Overview } from './datalist/bflx2-overview.js';
import { XfaDevice } from './powerline/index.js';
import { Bfl1Device } from './bt/bfl1-device.js';

export const DRIVERS = {
  table: TableDevice,
  mfl: MflOverview,
  matf: MatfCard,
  bflx2: Bflx2Overview,
  xfa: XfaDevice,
  bfl1: Bfl1Device,
};

export function deviceClassFor(model) {
  return DRIVERS[model.driver ?? 'table'] ?? TableDevice;
}

/** The connection class a model's wire protocol needs (undefined: the standard Link). */
export const linkClassFor = () => undefined; // every unit here speaks over the standard connection
