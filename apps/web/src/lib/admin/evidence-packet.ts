import type { ReportEventView, ReportItemMark, ReportView } from '@hushos/drive/api';
import { contentSize, type DriveNode, type ReportedPage } from '@hushos/drive/client';
import { makeZip } from 'client-zip';
import { createMD5, createSHA1 } from 'hash-wasm';
import { openSink } from '@/lib/drive/transfers/download-sinks';
import { type PacketTree, packetPaths, printable } from '@/lib/admin/packet-paths';
import { clientFor } from '@/lib/drive/drive';
import { openReader, readAll } from '@/lib/viewers/previews';
import { DISCLAIMER, GUIDANCE } from '@/lib/admin/authorities';
import { categoryLabel, statusLabel } from '@/lib/admin/reports';

/*
 * The evidence packet: everything an operator hands to an authority, built on
 * their device from the report and the decrypted content. A zip holding the
 * report as JSON and as prose, the record, every file's hashes (MD5 and SHA-1
 * because hotlines still key on them, SHA-256 because they should), the
 * category's guidance, and the files themselves except where possessing them
 * would itself be the offence.
 */

export const PACKET_FILE_MAX_BYTES = 256 * 1024 * 1024;

type Hashed = {
    /* The node this entry is, and its names as uploaded (root first), beside the cleaned path. */
    nodeId: string;
    names: string[];
    path: string;
    name: string;
    size: number;
    mime: string | null;
    modified: string | null;
    versionId: string | null;
    /* It came through a link people can add to: the account it is in didn't send it, and who did isn't known. */
    senderUnknown: boolean;
    md5: string | null;
    sha1: string | null;
    sha256: string | null;
    omitted: string | null;
};

async function digests(bytes: Uint8Array<ArrayBuffer>) {
    const [md5, sha1] = await Promise.all([createMD5(), createSHA1()]);
    md5.update(bytes);
    sha1.update(bytes);
    const sha256 = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return {
        md5: md5.digest('hex'),
        sha1: sha1.digest('hex'),
        sha256: Array.from(sha256, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    };
}

export async function buildEvidencePacket(
    report: ReportView,
    events: ReportEventView[],
    marks: ReadonlyMap<string, ReportItemMark>,
    opened: { node: DriveNode } | { page: ReportedPage },
    onProgress?: (done: number, total: number) => void,
) {
    // Walk the snapshot the way the operator sees it, names decrypted on this device; the
    // paths in the zip come from packetPaths, which keeps them inside it and apart.
    const byId = new Map<string, DriveNode>();
    async function walk(node: DriveNode): Promise<PacketTree> {
        byId.set(node.id, node);
        if (node.kind === 'file') return { id: node.id, name: node.name, kind: 'file' };
        const listing = await clientFor(node.workspaceId).listFolder(node.id);
        const children: PacketTree[] = [];
        for (const child of listing.children) children.push(await walk(child));
        return { id: node.id, name: node.name, kind: 'folder', children };
    }
    // The page of a link has a title and no files.
    const root = 'node' in opened ? opened.node : null;
    const page = 'page' in opened ? { linkId: opened.page.linkId, title: opened.page.title } : null;
    const forFiles = GUIDANCE[report.category];
    // So neither is there advice on the files "this packet" holds.
    const guidance = page
        ? {
              ...forFiles,
              handling: forFiles.handling.filter((line) => !/this packet/i.test(line)),
              includeFiles: false,
          }
        : forFiles;
    const { includeFiles } = guidance;
    const files = (root ? packetPaths(await walk(root)) : []).map((entry) => ({
        ...entry,
        node: byId.get(entry.nodeId)!,
    }));

    const hashed: Hashed[] = [];
    const contents: { name: string; input: Uint8Array; lastModified?: Date }[] = [];
    let done = 0;
    for (const file of files) {
        const size = contentSize(file.node) ?? 0;
        const base: Hashed = {
            nodeId: file.nodeId,
            names: file.names,
            path: file.path,
            name: file.node.name,
            size,
            mime: file.node.metadata?.mime ?? null,
            modified: file.node.metadata?.modified ?? null,
            versionId: file.node.currentVersion?.id ?? null,
            senderUnknown: marks.get(file.nodeId)?.fromLink ?? false,
            md5: null,
            sha1: null,
            sha256: null,
            omitted: null,
        };
        if (!file.node.currentVersion) {
            hashed.push({ ...base, omitted: 'no content' });
        } else if (size > PACKET_FILE_MAX_BYTES) {
            hashed.push({ ...base, omitted: `larger than ${PACKET_FILE_MAX_BYTES} bytes` });
        } else {
            const reader = openReader(file.node, false, true);
            try {
                const { bytes } = await readAll(reader, PACKET_FILE_MAX_BYTES);
                hashed.push({
                    ...base,
                    ...(await digests(bytes as Uint8Array<ArrayBuffer>)),
                    omitted: includeFiles ? null : 'withheld: hashes only for this category',
                });
                if (includeFiles)
                    contents.push({
                        name: `files/${file.path}`,
                        input: bytes,
                        lastModified: file.node.metadata?.modified
                            ? new Date(file.node.metadata.modified)
                            : undefined,
                    });
            } catch (error) {
                hashed.push({
                    ...base,
                    omitted: `could not be read: ${error instanceof Error ? error.message : 'unknown error'}`,
                });
            } finally {
                await reader.close();
            }
        }
        done += 1;
        onProgress?.(done, files.length);
    }

    const generatedAt = new Date().toISOString();
    // Whose Drive it is in, which is not always who uploaded it.
    const { uploader: owner, ...reported } = report;
    const summary = {
        generatedAt,
        report: { ...reported, owner },
        ...(root ? { item: { id: root.id, name: root.name, kind: root.kind } } : {}),
        ...(page ? { page } : { files: hashed }),
        record: events,
        guidance: { ...guidance, disclaimer: DISCLAIMER },
    };
    const text = [
        `HushOS evidence packet`,
        `Generated ${generatedAt}`,
        ``,
        `Report ${report.id}`,
        `Category: ${categoryLabel(report.category)}`,
        `Status: ${statusLabel(report)}${report.heldAt ? ' (on hold)' : ''}`,
        `Reported: ${report.createdAt}${report.via ? ` via ${report.via}` : ''}`,
        `Reporter: ${report.reporter.userId ? `account ${report.reporter.userId}` : `anonymous${report.reporter.email ? `, ${report.reporter.email}` : ''}`}`,
        `${page ? 'Made the link' : 'Owner of the Drive it is in'}: ${owner.email ?? 'unknown'}${owner.userId ? ` (account ${owner.userId})` : ''}${owner.suspended ? ', suspended' : ''}`,
        `Workspace: ${report.workspaceId}`,
        ...(root ? [`Reported item: ${printable(root.name)} (${root.kind}, node ${root.id})`] : []),
        ...(page
            ? [
                  `Reported: the page of a link that lets people add files (link ${page.linkId})`,
                  `Its title: ${page.title ? printable(page.title) : 'none'}`,
              ]
            : []),
        report.filedWith
            ? `Filed with: ${report.filedWith}${report.filedReference ? ` · ${report.filedReference}` : ''}`
            : `Filed with: nobody yet`,
        ``,
        `Reason given by the reporter:`,
        report.reason ?? 'Cleared when the report was released.',
        ``,
        ...(page ? [] : [`Files (${hashed.length})`]),
        ...hashed.flatMap((file) => [
            `- ${printable(file.path)}  ${file.size} bytes${file.mime ? `  ${file.mime}` : ''}${file.modified ? `  modified ${file.modified}` : ''}`,
            ...(file.senderUnknown ? ['    came through a link; the sender is not known'] : []),
            `    md5 ${file.md5 ?? '-'}`,
            `    sha1 ${file.sha1 ?? '-'}`,
            `    sha256 ${file.sha256 ?? '-'}`,
            ...(file.omitted ? [`    ${file.omitted}`] : []),
        ]),
        ...(page ? [] : [``]),
        `Record`,
        ...events.map(
            (event) =>
                `- ${event.createdAt}  ${event.action}${event.actorUserId ? `  by ${event.actorUserId}` : ''}${event.note ? `  ${event.note}` : ''}`,
        ),
        ``,
        `Guidance: ${guidance.title}`,
        guidance.deadline,
        ``,
        ...guidance.handling.map((line) => `- ${line}`),
        ``,
        `Where to file`,
        ...(guidance.authorities.length
            ? guidance.authorities.map(
                  (a) =>
                      `- ${a.name} (${a.where})${a.url ? `  ${a.url}` : ''}${a.note ? `  ${a.note}` : ''}`,
              )
            : ['- No authority applies to this category as reported.']),
        ``,
        DISCLAIMER,
        ``,
    ].join('\n');
    const hashesText = hashed
        .map((file) =>
            [
                printable(file.path),
                `md5=${file.md5 ?? '-'}`,
                `sha1=${file.sha1 ?? '-'}`,
                `sha256=${file.sha256 ?? '-'}`,
            ].join('  '),
        )
        .join('\n');
    const encoder = new TextEncoder();
    const entries = [
        { name: 'report.txt', input: encoder.encode(text) },
        { name: 'report.json', input: encoder.encode(JSON.stringify(summary, null, 2)) },
        ...(page ? [] : [{ name: 'hashes.txt', input: encoder.encode(`${hashesText}\n`) }]),
        ...contents,
    ];
    return { entries, files: hashed, includeFiles };
}

/* Streams the zip to disk through the same sinks a download uses. */
export async function saveEvidencePacket(
    report: ReportView,
    entries: { name: string; input: Uint8Array; lastModified?: Date }[],
) {
    const name = `hushos-report-${report.id.slice(0, 8)}-${report.category}.zip`;
    const sink = await openSink({ name, size: null });
    try {
        const reader = makeZip(
            entries.map((e) => ({ ...e, input: e.input as BlobPart })),
        ).getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await sink.write(value);
        }
        await sink.close();
    } catch (error) {
        await sink.abort(error);
        throw error;
    }
    return name;
}
