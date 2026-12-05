// The GLTFLoader every page uses: the vendored one, loading through the
// content-addressed glb store (glb-store.js, features/mesh-asset-size
// phase 5).
//
// `load` first asks `resolveGlb` where the URL really lives. A name the
// tree's manifest hashes is fetched as `glbs/<sha>.glb` -- with the loader's
// resourcePath pinned to the ORIGINAL URL's directory, because the blob is
// byte-identical to the per-tree glb and its texture URIs are spelled
// relative to where that file lives. A name with no sha loads exactly as it
// always did, so an untreated tree is served untouched. Resolution never
// throws into the page: any failure falls back to the plain URL.
//
// Subclassing covers `loadAsync` too (Loader.loadAsync calls this.load), and
// every module that shares a page's loader instance.

import { GLTFLoader as VendorGLTFLoader } from './vendor/loaders/GLTFLoader.js';
import * as THREE from 'three';
import { resolveGlb } from './glb-store.js';
import { withTextureEpoch } from './texture-url.js';
import { LoadMipDrop } from './texture-budget.js';

/** `mesh` as a plain Mesh: what a node with no skin draws of a skinned mesh. */
function rigidMesh(mesh) {
  if (!mesh.isSkinnedMesh) return mesh;
  const rigid = new THREE.Mesh(mesh.geometry, mesh.material);
  rigid.name = mesh.name;
  rigid.userData = mesh.userData;
  return rigid;
}

/**
 * A node that draws a skinned mesh without a skin of its own draws it rigid.
 *
 * glTF puts the skin on the node, so two nodes may share a mesh with joint
 * weights and only one of them skin it. The vendored loader asks the mesh
 * instead: one skinned use makes every use a SkinnedMesh, and the others are
 * never bound. The first bounding box taken of one reads `skeleton.bones` of
 * undefined, which ended the whole level's load: FHSW's T14 wears the Tiger's
 * ten-bone belt on eight bogies, so `_bind_belt` leaves it rigid (ANIM-28),
 * and Sector 318 places both tanks.
 */
class UnskinnedNodes {
  constructor(parser) {
    this.parser = parser;
    this.name = 'BFSTATS_unskinned_nodes';
  }

  createNodeMesh(nodeIndex) {
    const { json } = this.parser;
    const node = json.nodes[nodeIndex];
    if (node.mesh === undefined || node.skin !== undefined) return null;
    if (!json.meshes[node.mesh].isSkinnedMesh) return null;
    return this.parser.createNodeMesh(nodeIndex).then(object => {
      const swap = mesh => {
        const rigid = rigidMesh(mesh);
        const mapping = this.parser.associations.get(mesh);
        if (rigid !== mesh && mapping) this.parser.associations.set(rigid, mapping);
        return rigid;
      };
      if (!object.isGroup) return swap(object);
      // A mesh of several primitives: a group, its primitives in file order.
      const parts = object.children.map(swap);
      object.clear();
      object.add(...parts);
      return object;
    });
  }
}

export class GLTFLoader extends VendorGLTFLoader {
  constructor(manager) {
    super(manager);
    // Every texture a glb names is asked for by its epoch URL (texture-url.js):
    // the edge may hold a stale 404 for the plain one.
    withTextureEpoch(this.manager);
    this.register(parser => new UnskinnedNodes(parser));
    // A phone's colour maps load a mip down, and their decoded bitmaps are
    // let go once uploaded (texture-budget.js); with no drop set this does
    // nothing.
    this.register(parser => new LoadMipDrop(parser));
  }

  load(url, onLoad, onProgress, onError) {
    resolveGlb(url)
      .catch(() => ({ url, resourcePath: null }))
      .then(({ url: resolved, resourcePath }) => {
        if (!resourcePath) {
          super.load(url, onLoad, onProgress, onError);
          return;
        }
        // A page that set its own resourcePath keeps it; the vendor loader
        // reads the field synchronously at the top of load(), so setting it
        // around the call is safe however many loads share this instance.
        const kept = this.resourcePath;
        this.resourcePath = kept || resourcePath;
        try {
          super.load(resolved, onLoad, onProgress, onError);
        } finally {
          this.resourcePath = kept;
        }
      });
  }
}
