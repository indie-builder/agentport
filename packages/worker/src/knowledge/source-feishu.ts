import {
  type DriveFile,
  dispositionFilename,
  EXPORT_KINDS,
  exportFeishuFile,
  type FeishuAuth,
  feishuAuthFor,
  feishuFetchOptions,
  getWikiNode,
  listDriveFiles,
  listWikiNodes,
  readDocxBlocks,
  type WikiNode,
  wikiDownloadFormat,
} from './feishu-api.js';
import { docxToMarkdown } from './feishu-docx.js';
import { guardSourceItem } from './source-connector-kit.js';
import {
  BINARY_MIME_BY_EXTENSION,
  declaredMime,
  extensionWithDot,
  mimeForExtension,
} from './source-formats.js';
import { fetchChecked, readBytesCapped } from './source-http.js';
import { sanitizeSegment, uniquePath } from './source-paths.js';
import type { SourceConfig, SourceFailure, SourceItem, SourceSnapshot } from './source-types.js';
import {
  failureOf,
  parseCursor,
  snapshotOf,
  sourceCursorSchema,
  titleWithExtension,
} from './source-utils.js';

type EmitTarget = {
  auth: FeishuAuth;
  exportFiles: boolean;
  objToken: string;
  objType: string;
  externalId: string;
  baseTitle: string;
  prefix: string[];
  pathToken: string;
  sourceUrl: string;
  label: string;
  usedPaths: Set<string>;
  items: SourceItem[];
  failures: SourceFailure[];
  signal: AbortSignal | undefined;
};

async function emitExportOrDocx(target: EmitTarget): Promise<boolean> {
  if (target.exportFiles && EXPORT_KINDS[target.objType]) {
    await guardSourceItem(
      target.failures,
      target.externalId,
      target.baseTitle,
      target.signal,
      async () => {
        const exported = await exportFeishuFile(
          target.auth,
          target.objToken,
          target.objType,
          target.signal,
          target.label,
        );
        const title = titleWithExtension(target.baseTitle, exported.extension);
        target.items.push({
          externalId: target.externalId,
          title,
          path: uniquePath([...target.prefix, title].join('/'), target.usedPaths, target.pathToken),
          sourceUrl: target.sourceUrl,
          content: '',
          bytes: exported.bytes,
          mimeType: exported.mimeType,
        });
      },
    );
    return true;
  }
  if (!target.exportFiles && target.objType === 'docx') {
    await guardSourceItem(
      target.failures,
      target.externalId,
      target.baseTitle,
      target.signal,
      async () => {
        const blocks = await readDocxBlocks(target.auth, target.objToken);
        target.items.push({
          externalId: target.externalId,
          title: target.baseTitle,
          path: uniquePath(
            [...target.prefix, `${target.baseTitle}.md`].join('/'),
            target.usedPaths,
            target.pathToken,
          ),
          sourceUrl: target.sourceUrl,
          content: docxToMarkdown(blocks),
          mimeType: 'text/markdown',
        });
      },
    );
    return true;
  }
  return false;
}

async function emitWikiBinaryFile(target: EmitTarget): Promise<'continue' | 'stop'> {
  let stopTree = false;
  await guardSourceItem(
    target.failures,
    target.externalId,
    target.baseTitle,
    target.signal,
    async () => {
      const response = await fetchChecked(
        `${target.auth.base}/open-apis/drive/v1/files/${encodeURIComponent(target.objToken)}/download`,
        { ...feishuFetchOptions(target.auth), authFailure: 'item' },
      );
      const metadata = wikiDownloadFormat(
        dispositionFilename(response.headers.get('content-disposition')),
        response.headers.get('content-type'),
      );
      if (metadata === 'conflict') {
        target.failures.push(
          failureOf(
            target.externalId,
            target.baseTitle,
            new Error(`feishu wiki file ${target.pathToken} download name and type disagree`),
            false,
          ),
        );
        stopTree = true;
        return;
      }
      const ext = extensionWithDot(target.baseTitle);
      const fallbackMime = BINARY_MIME_BY_EXTENSION[ext] ? mimeForExtension(ext) : undefined;
      const format =
        metadata ?? (fallbackMime ? { extension: ext.slice(1), mimeType: fallbackMime } : null);
      if (!format) {
        target.failures.push(
          failureOf(
            target.externalId,
            target.baseTitle,
            new Error(`feishu wiki file ${target.pathToken} has no trustworthy download format`),
            false,
          ),
        );
        stopTree = true;
        return;
      }
      const title = `${ext ? target.baseTitle.slice(0, -ext.length) : target.baseTitle}.${format.extension}`;
      target.items.push({
        externalId: target.externalId,
        title,
        path: uniquePath([...target.prefix, title].join('/'), target.usedPaths, target.pathToken),
        sourceUrl: target.sourceUrl,
        content: '',
        bytes: await readBytesCapped(response, `feishu wiki file ${target.pathToken}`),
        mimeType: format.mimeType,
      });
    },
  );
  return stopTree ? 'stop' : 'continue';
}

export async function readFeishu(
  config: SourceConfig,
  cursor: Record<string, unknown> | undefined,
  signal: AbortSignal | undefined,
): Promise<SourceSnapshot> {
  const previous = parseCursor('feishu', sourceCursorSchema, cursor);
  const { auth, settings, base } = await feishuAuthFor(config, signal);
  const namespace = settings.region === 'lark' ? 'lark' : 'feishu';
  const exportFiles = settings.exportFiles === true;
  const webBase = new URL(base).hostname.endsWith('larksuite.com')
    ? { wiki: 'https://larksuite.com/wiki', docx: 'https://larksuite.com/docx' }
    : { wiki: 'https://feishu.cn/wiki', docx: 'https://feishu.cn/docx' };
  const usedPaths = new Set<string>();
  const items: SourceItem[] = [];
  const failures: SourceFailure[] = [];

  if (settings.folderToken) {
    const visited = new Set<string>();
    const emitDriveItem = async (file: DriveFile, prefix: string[]): Promise<void> => {
      const baseTitle = sanitizeSegment(file.name, file.token);
      const externalId = `${namespace}:drive:${file.token}`;
      const sourceUrl = file.url ?? `${webBase.docx}/${file.token}`;
      const target: EmitTarget = {
        auth,
        exportFiles,
        objToken: file.token,
        objType: file.type,
        externalId,
        baseTitle,
        prefix,
        pathToken: file.token,
        sourceUrl,
        label: `feishu drive ${file.token}`,
        usedPaths,
        items,
        failures,
        signal,
      };
      if (await emitExportOrDocx(target)) return;
      if (file.type === 'file') {
        await guardSourceItem(failures, externalId, baseTitle, signal, async () => {
          const response = await fetchChecked(
            `${base}/open-apis/drive/v1/files/${encodeURIComponent(file.token)}/download`,
            { ...feishuFetchOptions(auth), authFailure: 'item' },
          );
          const mimeType =
            mimeForExtension(extensionWithDot(file.name)) ??
            declaredMime(response.headers.get('content-type')) ??
            'application/octet-stream';
          items.push({
            externalId,
            title: baseTitle,
            path: uniquePath([...prefix, baseTitle].join('/'), usedPaths, file.token),
            sourceUrl,
            content: '',
            bytes: await readBytesCapped(response, `feishu drive file ${file.name}`),
            mimeType,
          });
        });
        return;
      }
      failures.push(
        failureOf(externalId, baseTitle, new Error(`unsupported drive type ${file.type}`), false),
      );
    };

    const walk = async (folderToken: string, prefix: string[]): Promise<void> => {
      if (visited.has(folderToken)) return;
      visited.add(folderToken);
      for (const file of await listDriveFiles(auth, folderToken)) {
        if (file.type === 'folder') {
          await walk(file.token, [...prefix, sanitizeSegment(file.name, file.token)]);
        } else if (file.type === 'shortcut') {
          const target = file.shortcut_info?.target_token;
          const targetType = file.shortcut_info?.target_type;
          if (!target || !targetType) {
            failures.push(
              failureOf(
                `${namespace}:drive:${file.token}`,
                sanitizeSegment(file.name, file.token),
                new Error(`shortcut ${file.token} has no readable target`),
                false,
              ),
            );
          } else if (targetType === 'folder') {
            await walk(target, prefix);
          } else {
            await emitDriveItem({ ...file, token: target, type: targetType }, prefix);
          }
        } else {
          await emitDriveItem(file, prefix);
        }
      }
    };
    await walk(settings.folderToken, []);
  } else {
    const walk = async (node: WikiNode, prefix: string[], spaceId: string): Promise<void> => {
      const baseTitle = sanitizeSegment(node.title ?? '', node.node_token);
      const externalId = `${namespace}:wiki:${node.node_token}`;
      const target: EmitTarget = {
        auth,
        exportFiles,
        objToken: node.obj_token,
        objType: node.obj_type,
        externalId,
        baseTitle,
        prefix,
        pathToken: node.node_token,
        sourceUrl: `${webBase.wiki}/${encodeURIComponent(node.node_token)}`,
        label: `feishu wiki ${node.node_token}`,
        usedPaths,
        items,
        failures,
        signal,
      };
      if (!(await emitExportOrDocx(target))) {
        if (exportFiles && node.obj_type === 'file') {
          if ((await emitWikiBinaryFile(target)) === 'stop') return;
        } else {
          failures.push(
            failureOf(
              externalId,
              baseTitle,
              new Error(`unsupported obj_type ${node.obj_type}`),
              false,
            ),
          );
        }
      }
      if (node.has_child) {
        for (const childNode of await listWikiNodes(auth, spaceId, node.node_token)) {
          await walk(childNode, [...prefix, baseTitle], spaceId);
        }
      }
    };

    if (settings.nodeToken) {
      const root = await getWikiNode(auth, settings.nodeToken);
      const spaceId = settings.spaceId ?? root.space_id;
      if (!spaceId) throw new Error('feishu wiki node did not report a space_id');
      await walk(root, [], spaceId);
    } else if (settings.spaceId) {
      for (const node of await listWikiNodes(auth, settings.spaceId, undefined)) {
        await walk(node, [], settings.spaceId);
      }
    }
  }

  return snapshotOf(items, failures, previous);
}

export async function probeFeishu(
  config: SourceConfig,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { auth, settings } = await feishuAuthFor(config, signal);
  if (settings.folderToken) await listDriveFiles(auth, settings.folderToken, true);
  else if (settings.nodeToken) await getWikiNode(auth, settings.nodeToken);
  else if (settings.spaceId) await listWikiNodes(auth, settings.spaceId, undefined, true);
}
