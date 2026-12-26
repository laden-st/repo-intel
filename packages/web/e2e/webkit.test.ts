import { webkit } from "playwright";

import { defineScenarios } from "./scenarios.ts";

defineScenarios(webkit);
