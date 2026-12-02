// The shared app modules (src/model, src/api) reference a few browser globals
// inside functions the Worker never calls; declare them for type-checking only.
declare const document: any
declare const window: any
declare const localStorage: any
declare function matchMedia(q: string): any
