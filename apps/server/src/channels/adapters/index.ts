/** Every channel adapter the server has. A new provider is one file next to these and one line here. */
import type { ChannelAdapterInfo } from "@embed-assistant/protocol";
import type { ChannelAdapter } from "../adapter.js";
import { simulator } from "./simulator.js";
import { telegram } from "./telegram.js";
import { whatsapp } from "./whatsapp.js";

export const ADAPTERS: readonly ChannelAdapter[] = [whatsapp, telegram, simulator];

export const adapterOf = (id: string): ChannelAdapter | null => ADAPTERS.find((a) => a.id === id) ?? null;

/** What the admin API lists: the fields to draw a form from, and the capabilities with default settings. */
export const adapterInfo = (a: ChannelAdapter): ChannelAdapterInfo => ({
  id: a.id,
  title: a.title,
  docsUrl: a.docsUrl,
  fields: [...a.fields],
  capabilities: a.capabilities({ settings: Object.fromEntries(a.fields.map((f) => [f.name, f.default])) }),
});
