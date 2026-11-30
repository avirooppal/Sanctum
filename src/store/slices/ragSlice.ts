import type { StateCreator } from "zustand";
import type { DocumentCollection, IngestedDocument } from "../../../contracts/types/index.ts";
import { globalVectorStore, type VectorChunk } from "../../../core/ai/rag/vectorStore.ts";
import { deleteDocChunksFromVaultDb, saveChunksToVaultDb } from "../../lib/vaultStorage.ts";

export interface RagSlice {
  collections: DocumentCollection[];
  activeCollectionId: string;
  documents: IngestedDocument[];
  selectedChunkDocumentId: string | null;
  ragSearchQuery: string;
  searchedChunks: VectorChunk[];
  chunkSize: number;
  overlap: number;

  setActiveCollectionId: (id: string) => void;
  createCollection: (name: string, description: string, embeddingModel: string) => void;
  uploadDocument: (
    collectionId: string,
    file: { name: string; size: number; type: IngestedDocument["type"]; rawContent: string }
  ) => void;
  deleteDocument: (docId: string) => void;
  setSelectedChunkDocumentId: (docId: string | null) => void;
  setRagSearchQuery: (q: string) => void;
  setChunkSize: (size: number) => void;
  setOverlap: (overlap: number) => void;
}

export const createRagSlice: StateCreator<any, [], [], RagSlice> = (set, get) => ({
  collections: [
    {
      id: "col-default",
      name: "Default Knowledge Vault",
      description: "Local private document vault with on-device 1024d vector indexing.",
      documentCount: 0,
      totalChunks: 0,
      embeddingModel: "Cosine-1024 (On-Device)",
      vectorDimensions: 1024,
      createdAt: "Just now",
    },
  ],
  activeCollectionId: "col-default",
  documents: [],
  selectedChunkDocumentId: null,
  ragSearchQuery: "",
  searchedChunks: [],
  chunkSize: 800,
  overlap: 120,

  setActiveCollectionId: (id) => set({ activeCollectionId: id }),

  setChunkSize: (size) => set({ chunkSize: size }),
  setOverlap: (overlap) => set({ overlap }),

  createCollection: (name, description, embeddingModel) => {
    const newCol: DocumentCollection = {
      id: `col-${Date.now()}`,
      name,
      description,
      documentCount: 0,
      totalChunks: 0,
      embeddingModel,
      vectorDimensions: 1024,
      createdAt: "Just now",
    };
    set((state: any) => ({
      collections: [...state.collections, newCol],
      activeCollectionId: newCol.id,
    }));
  },

  uploadDocument: (collectionId, file) => {
    const newDocId = `doc-${crypto.randomUUID()}`;
    const configuredChunkSize = get().chunkSize || 800;
    const configuredOverlap = get().overlap ?? 120;

    // Small documents index inline; large documents yield to the event loop in slices
    // so typing, diff review, and run cancellation never stall behind vectorization.
    if (file.rawContent.length <= 24000) {
      const vectorChunks = globalVectorStore.addDocument(
        newDocId,
        file.name,
        file.rawContent,
        configuredChunkSize,
        configuredOverlap
      );
      void saveChunksToVaultDb(vectorChunks, globalVectorStore.getEmbeddingModel());

      const newDoc: IngestedDocument = {
        id: newDocId,
        collectionId,
        name: file.name,
        sizeBytes: file.size,
        type: file.type,
        status: "indexed",
        chunkCount: vectorChunks.length,
        indexedAt: "Just now",
        chunks: vectorChunks.map((c) => ({
          id: c.id,
          docId: c.docId,
          chunkIndex: c.chunkIndex,
          content: c.content,
          tokenCount: c.tokenCount,
          embeddingDimensions: 1024,
        })),
      };

      set((state: any) => ({
        documents: [newDoc, ...state.documents],
        collections: state.collections.map((c: DocumentCollection) =>
          c.id === collectionId
            ? {
                ...c,
                documentCount: c.documentCount + 1,
                totalChunks: c.totalChunks + vectorChunks.length,
              }
            : c
        ),
        selectedChunkDocumentId: newDocId,
        searchedChunks: globalVectorStore.search(state.ragSearchQuery, 4),
      }));
      return;
    }

    const pendingDoc: IngestedDocument = {
      id: newDocId,
      collectionId,
      name: file.name,
      sizeBytes: file.size,
      type: file.type,
      status: "processing",
      chunkCount: 0,
      indexedAt: "Indexing...",
      chunks: [],
    };
    set((state: any) => ({
      documents: [pendingDoc, ...state.documents],
      collections: state.collections.map((c: DocumentCollection) =>
        c.id === collectionId ? { ...c, documentCount: c.documentCount + 1 } : c
      ),
      selectedChunkDocumentId: newDocId,
    }));

    const SLICE_CHARS = 20000;
    const allChunks: VectorChunk[] = [];
    let offset = 0;
    let partIdx = 0;

    const processNextSlice = () => {
      if (offset >= file.rawContent.length) {
        void saveChunksToVaultDb(allChunks, globalVectorStore.getEmbeddingModel());
        set((state: any) => ({
          documents: state.documents.map((d: IngestedDocument) =>
            d.id === newDocId
              ? {
                  ...d,
                  status: "indexed",
                  chunkCount: allChunks.length,
                  indexedAt: "Just now",
                  chunks: allChunks.map((c) => ({
                    id: c.id,
                    docId: c.docId,
                    chunkIndex: c.chunkIndex,
                    content: c.content,
                    tokenCount: c.tokenCount,
                    embeddingDimensions: 1024,
                  })),
                }
              : d
          ),
          collections: state.collections.map((c: DocumentCollection) =>
            c.id === collectionId
              ? { ...c, totalChunks: c.totalChunks + allChunks.length }
              : c
          ),
          searchedChunks: globalVectorStore.search(state.ragSearchQuery, 4),
        }));
        return;
      }

      const sliceText = file.rawContent.slice(offset, offset + SLICE_CHARS);
      const partId = partIdx === 0 ? newDocId : `${newDocId}-p${partIdx}`;
      const sliceChunks = globalVectorStore.addDocument(
        partId,
        file.name,
        sliceText,
        configuredChunkSize,
        configuredOverlap
      );
      allChunks.push(...sliceChunks);
      offset += SLICE_CHARS;
      partIdx++;
      setTimeout(processNextSlice, 0);
    };

    setTimeout(processNextSlice, 0);
  },

  deleteDocument: (docId) => {
    globalVectorStore.removeDocument(docId);
    void deleteDocChunksFromVaultDb(docId);
    set((state: any) => {
      const doc = state.documents.find((d: IngestedDocument) => d.id === docId);
      if (!doc) return state;
      return {
        documents: state.documents.filter((d: IngestedDocument) => d.id !== docId),
        collections: state.collections.map((c: DocumentCollection) =>
          c.id === doc.collectionId
            ? {
                ...c,
                documentCount: Math.max(0, c.documentCount - 1),
                totalChunks: Math.max(0, c.totalChunks - doc.chunkCount),
              }
            : c
        ),
        selectedChunkDocumentId:
          state.selectedChunkDocumentId === docId ? null : state.selectedChunkDocumentId,
        searchedChunks: globalVectorStore.search(state.ragSearchQuery, 4),
      };
    });
  },

  setSelectedChunkDocumentId: (docId) => set({ selectedChunkDocumentId: docId }),

  setRagSearchQuery: (q) => {
    const results = globalVectorStore.search(q, 4, 0.15);
    set({ ragSearchQuery: q, searchedChunks: results });
  },
});
