#!/usr/bin/env node
// opencad: the same program as coco, started in CAD mode and under its own name.
globalThis.COCO_APP_NAME = 'opencad';
await import('./coco.js');
