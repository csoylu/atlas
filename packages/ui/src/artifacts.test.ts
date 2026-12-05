import { describe, expect, it } from 'vitest';
import { isImageUrl, mediaKind, versionLabel, folderName } from './artifacts.ts';

describe('artifacts helpers', () => {
  it('detects image links, ignoring query and hash', () => {
    expect(isImageUrl('/api/files/atlas/shots/a.png')).toBe(true);
    expect(isImageUrl('/api/files/atlas/shots/A.JPG?v=2#x')).toBe(true);
    expect(isImageUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(isImageUrl('http://localhost:5174')).toBe(false);
    expect(isImageUrl('/api/files/atlas/view.html?img=a.png')).toBe(false);
    expect(isImageUrl('')).toBe(false);
  });
  it('detects video and audio links (#500), ignoring query, hash and case', () => {
    expect(mediaKind('/api/files/paris@elif-instagram/output/elif_nailart_TR_reel.mp4')).toBe('video');
    expect(mediaKind('/api/files/a/clip.MOV?v=2#t=3')).toBe('video');
    expect(mediaKind('https://example.com/x.webm')).toBe('video');
    expect(mediaKind('/api/files/a/x.m4v')).toBe('video');
    expect(mediaKind('data:video/mp4;base64,AAAA')).toBe('video');
    expect(mediaKind('/api/files/a/voice.mp3')).toBe('audio');
    expect(mediaKind('/api/files/a/voice.M4A')).toBe('audio');
    expect(mediaKind('/api/files/a/take.wav')).toBe('audio');
    expect(mediaKind('/api/files/a/take.ogg')).toBe('audio');
    expect(mediaKind('data:audio/wav;base64,AAAA')).toBe('audio');
    expect(mediaKind('/api/files/a/shot.png')).toBe(null);
    expect(mediaKind('/api/files/a/page.html?f=x.mp4')).toBe(null);
    expect(mediaKind('http://localhost:5174')).toBe(null);
    expect(mediaKind('')).toBe(null);
  });
  it('labels versions and folders', () => {
    expect(versionLabel(3, 3)).toBe('v3');
    expect(versionLabel(1, 3)).toBe('v1 of 3');
    expect(folderName([{ id: 'f1', name: 'Feeds', createdAt: '', projectId: 'atlas' }], 'f1')).toBe('Feeds');
    expect(folderName([], null)).toBe('Unfiled');
  });
});
