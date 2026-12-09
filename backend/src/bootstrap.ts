import { getSettings } from './db';

/** Start-up check: makes sure the settings document exists. There are no local accounts: everyone signs in through the ERP. */
export async function ensureSettings() {
  await getSettings();
}
