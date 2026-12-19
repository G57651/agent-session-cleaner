#!/usr/bin/env node
// Internal engine entry for the Agent Session Cleaner Mac GUI.
// Not a user CLI: the AppKit app shells out to this with JSON commands.

import { main } from '../src/engine.mjs'

main()
