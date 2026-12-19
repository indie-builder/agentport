import { afterEach, describe, expect, test } from 'bun:test';

import { SourceAuthError, SourceCollector, type SourceConfig } from '../src/knowledge/connector-kit.js';
import {
  buildWecomDownloadHeaders,
  parseWecomFileItem,
  parseWecomFileList,
  probeWecomDrive,
  readWecomDrive,
  wecomFileRevision,
} from '../src/knowledge/source-wecom-drive.js';

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

describe('wecom_drive parsing helpers', () => {
  test('parseWecomFileItem and parseWecomFileList parse valid payloads and reject invalid ones', () => {
    const parsed = parseWecomFileList({
      has_more: true,
      next_start: 100,
      file_list: {
        item: [
          {
            fileid: 'f_1',
            file_name: 'guide.md',
            spaceid: 's_1',
            fatherid: 's_1',
            file_type: 2,
            file_status: 1,
            file_size: 42,
            mtime: 1700000000,
            sha: 'abc123',
            url: 'https://doc.weixin.qq.com/f_1',
          },
        ],
      },
    });
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextStart).toBe(100);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toEqual({
      fileId: 'f_1',
      fileName: 'guide.md',
      spaceId: 's_1',
      fatherId: 's_1',
      fileType: 2,
      fileStatus: 1,
      fileSize: 42,
      mtime: 1700000000,
      sha: 'abc123',
      md5: undefined,
      url: 'https://doc.weixin.qq.com/f_1',
    });
    expect(wecomFileRevision(parsed.items[0]!)).toBe('abc123:1700000000:42');
    expect(
      wecomFileRevision({ fileId: 'f_only', sha: undefined, md5: undefined, mtime: undefined, fileSize: undefined }),
    ).toBe('f_only');
    expect(() => parseWecomFileItem({ file_name: 'missing-id.md', file_type: 2 })).toThrow(/fileid/);
  });

  test('buildWecomDownloadHeaders builds safe cookie header and rejects header injection', () => {
    expect(buildWecomDownloadHeaders('wedrive_sid', 'tok_abc')).toEqual({ cookie: 'wedrive_sid=tok_abc' });
    expect(buildWecomDownloadHeaders('', 'tok_abc')).toEqual({});
    expect(buildWecomDownloadHeaders('bad;name', 'tok')).toEqual({});
    expect(buildWecomDownloadHeaders('good', 'bad\r\nvalue')).toEqual({});
  });
});

describe('wecom_drive connector end-to-end against mock server', () => {
  test('probes and reads paginated space + nested folder with cookie-authenticated downloads', async () => {
    const seenCookies: string[] = [];
    const mdBytes = Buffer.from('# WeCom Guide\nHello world', 'utf8');
    const txtBytes = Buffer.from('Nested note', 'utf8');
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/cgi-bin/gettoken') {
          if (u.searchParams.get('corpsecret') === 'bad_secret')
            return Response.json({ errcode: 40014, errmsg: 'invalid secret' });
          return Response.json({ errcode: 0, errmsg: 'ok', access_token: 'tok_live', expires_in: 7200 });
        }
        if (u.pathname === '/cgi-bin/wedrive/space_info') {
          const body = (await req.json()) as { spaceid: string };
          return Response.json({ errcode: 0, space_info: { spaceid: body.spaceid, space_name: 'Team Space' } });
        }
        if (u.pathname === '/cgi-bin/wedrive/file_list') {
          const body = (await req.json()) as { fatherid: string; start: number };
          if (body.fatherid === 'sp_1' && body.start === 0) {
            return Response.json({
              errcode: 0,
              has_more: true,
              next_start: 1,
              file_list: {
                item: [
                  {
                    fileid: 'f_md',
                    file_name: 'guide.md',
                    spaceid: 'sp_1',
                    file_type: 2,
                    file_status: 1,
                    file_size: mdBytes.length,
                    mtime: 100,
                    sha: 'sha_md',
                  },
                  {
                    fileid: 'f_deleted',
                    file_name: 'old.md',
                    spaceid: 'sp_1',
                    file_type: 2,
                    file_status: 2,
                    file_size: 10,
                  },
                ],
              },
            });
          }
          if (body.fatherid === 'sp_1' && body.start === 1) {
            return Response.json({
              errcode: 0,
              has_more: false,
              file_list: {
                item: [
                  { fileid: 'dir_sub', file_name: 'Specs', spaceid: 'sp_1', file_type: 1, file_status: 1 },
                  { fileid: 'f_wedoc', file_name: 'Online Doc', spaceid: 'sp_1', file_type: 3, file_status: 1 },
                ],
              },
            });
          }
          if (body.fatherid === 'dir_sub') {
            return Response.json({
              errcode: 0,
              has_more: false,
              file_list: {
                item: [
                  {
                    fileid: 'f_txt',
                    file_name: 'note.txt',
                    spaceid: 'sp_1',
                    file_type: 2,
                    file_status: 1,
                    file_size: txtBytes.length,
                    mtime: 200,
                  },
                ],
              },
            });
          }
        }
        if (u.pathname === '/cgi-bin/wedrive/file_download') {
          const body = (await req.json()) as { fileid: string };
          return Response.json({
            errcode: 0,
            download_url: `${u.origin}/dl/${body.fileid}`,
            cookie_name: 'wedrive_auth',
            cookie_value: `cv_${body.fileid}`,
          });
        }
        if (u.pathname === '/dl/f_md') {
          seenCookies.push(req.headers.get('cookie') ?? '');
          return new Response(mdBytes, { headers: { 'content-type': 'text/markdown' } });
        }
        if (u.pathname === '/dl/f_txt') {
          seenCookies.push(req.headers.get('cookie') ?? '');
          return new Response(txtBytes, { headers: { 'content-type': 'text/plain' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    servers.push(srv);

    const cfg: SourceConfig = {
      type: 'wecom_drive',
      url: `http://127.0.0.1:${srv.port}`,
      credentials: { corpSecret: 'sec_ok' },
      settings: { corpId: 'ww123', rangeKind: 'wecom_drive_space', resourceId: 'sp_1' },
      allowLoopback: true,
      nodeEnv: 'test',
    };

    await probeWecomDrive(cfg);

    const col = new SourceCollector('ksrc_1', 'krng_1');
    await readWecomDrive({ config: cfg, signal: undefined, col });

    const okItems = col.items.filter((i) => !i.failure);
    const failedItems = col.items.filter((i) => i.failure);
    expect(okItems.map((i) => ({ title: i.title, path: i.sourcePath, rev: i.revision }))).toEqual([
      { title: 'guide.md', path: 'guide.md', rev: 'sha_md:100:25' },
      { title: 'note.txt', path: 'Specs/note.txt', rev: '200:11' },
    ]);
    expect(failedItems).toHaveLength(1);
    expect(failedItems[0]?.failure?.code).toBe('unsupported_type');
    expect(seenCookies).toContain('wedrive_auth=cv_f_md');
    expect(seenCookies).toContain('wedrive_auth=cv_f_txt');

    const badCfg: SourceConfig = { ...cfg, credentials: { corpSecret: 'bad_secret' } };
    await expect(probeWecomDrive(badCfg)).rejects.toBeInstanceOf(SourceAuthError);
  });
});
