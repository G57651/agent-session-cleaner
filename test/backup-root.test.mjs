// Backup location rule: db-backups lives next to the terminal file that
// launched the engine (standalone .cmd), not in a hidden home folder.

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { backupRootDir } from '../src/util.mjs'

test('backupRootDir: explicit ASC_BACKUP_DIR override wins', () => {
  process.env.ASC_BACKUP_DIR = 'D:\\asc-fix\\backups'
  delete process.env.ASC_LAUNCH_DIR
  try {
    assert.equal(backupRootDir(), 'D:\\asc-fix\\backups')
  } finally {
    delete process.env.ASC_BACKUP_DIR
  }
})

test('backupRootDir: standalone .cmd launch → db-backups next to the .cmd', () => {
  delete process.env.ASC_BACKUP_DIR
  process.env.ASC_LAUNCH_DIR = 'C:\\Users\\me\\Desktop\\dist\\'
  try {
    assert.equal(backupRootDir(), 'C:\\Users\\me\\Desktop\\dist\\db-backups')
  } finally {
    delete process.env.ASC_LAUNCH_DIR
  }
})

test('backupRootDir: without env, falls back to the entry script directory', () => {
  delete process.env.ASC_BACKUP_DIR
  delete process.env.ASC_LAUNCH_DIR
  const expected = process.argv[1]
    ? path.win32.join(path.dirname(path.resolve(process.argv[1])), 'db-backups')
    : path.win32.join(process.env.USERPROFILE || process.env.HOME, '.agent-session-cleaner', 'db-backups')
  assert.equal(backupRootDir(), expected)
})
