import { chromium } from "playwright";

import { defineScenarios } from "./scenarios.ts";

defineScenarios(chromium);
