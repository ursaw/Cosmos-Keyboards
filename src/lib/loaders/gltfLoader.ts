import type { Mesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { makeAsyncCacher } from './cacher'

// Lazy (non-eager) so only the models actually used are requested. An eager glob makes every
// page and worker import ~360 URL modules up front, which in dev mode floods the browser with
// requests (net::ERR_INSUFFICIENT_RESOURCES) and can make workers fail to load.
let glbUrls: Record<string, () => Promise<string>> | undefined = {}
try {
  glbUrls = import.meta.glob<string>(['$target/*.glb', '$assets/*.glb'], { query: '?url', import: 'default' })
} catch (e) {
  glbUrls = undefined
}
const loader = new GLTFLoader()

const load = async (url: string) =>
  glbUrls
    ? loader.loadAsync(url)
    : loader.parseAsync((await (await import(process.env.FS!)).readFile(url)).buffer, '')

const cacher = makeAsyncCacher(async (url: string) => {
  let resolved: string
  if (glbUrls) {
    if (!glbUrls[url]) throw new Error(`Model for url ${url} does not exist`)
    resolved = await glbUrls[url]()
  } else {
    const urls = JSON.parse(process.env.GLB_URLS!)
    if (!urls[url]) throw new Error(`Model for url ${url} does not exist`)
    resolved = urls[url].default
  }
  return load(resolved).then(g => (g.scene.children[0] as Mesh).geometry)
})

export default function loadGLTF(url: string) {
  return cacher(url, url)
}
