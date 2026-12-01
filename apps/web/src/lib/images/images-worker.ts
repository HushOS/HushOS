/* The image worker (images.tool-worker.ts), a same-origin module worker: conversion's and the image editor's. */
export function imagesWorker() {
    return new Worker(new URL('./images.tool-worker.ts', import.meta.url), {
        type: 'module',
        name: 'images',
    });
}
