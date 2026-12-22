// Panel registry. SDD §2.2. Order is draw order.

import type { Panel } from "../panel";
import { agents } from "./agents";
import { clock } from "./clock";
import { hello } from "./hello";

// Each panel has its own data type; the registry erases it (data round-trips through JSON in $.store).
export const PANELS: readonly Panel<any>[] = [agents, hello, clock];
