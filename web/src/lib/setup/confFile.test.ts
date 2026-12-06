import assert from 'node:assert/strict'
import test from 'node:test'
import { parseConfFile } from './confFile.ts'

test('a .conf file reads its export lines, with legacy keys renamed', () => {
  const parsed = parseConfFile([
    '# a comment',
    "export CAM_SIZE='40G'",
    '# export MUSIC_SIZE=\'4G\'',
    'export camsize=30G',
    'export archiveserver=nas.local',
    "export NOTIFICATION_TITLE='it'\\''s'",
  ].join('\n'))
  assert.deepEqual(parsed, { CAM_SIZE: '40G', camsize: '30G', ARCHIVE_SERVER: 'nas.local', NOTIFICATION_TITLE: "it's" })
})
