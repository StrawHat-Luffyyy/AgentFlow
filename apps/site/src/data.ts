import raw from "virtual:evidence";
import type { Evidence } from "../evidence/schema.js";

/** Build-time evidence. The Vite plugin validated it against the zod schema before emitting it. */
export const evidence = raw as Evidence;
