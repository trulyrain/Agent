export type NonChatModelCategory =
  | "embedding"
  | "reranking"
  | "media-generation"
  | "realtime"
  | "moderation";

export interface NonChatModelClassification {
  category: NonChatModelCategory;
  detail: string;
}

const SEGMENT_PREFIX = "(?:^|[/_.-])";
const SEGMENT_SUFFIX = "(?=$|[/_.-])";
const RERANKING_MODEL = new RegExp(
  `${SEGMENT_PREFIX}(?:rerank|reranker|ranker)${SEGMENT_SUFFIX}`,
  "i",
);
const EMBEDDING_MODEL = new RegExp(
  `${SEGMENT_PREFIX}(?:embedding|embeddings|embed|bge|e5|gte|kure|retrieval|retriever)${SEGMENT_SUFFIX}`,
  "i",
);

export function isLikelyChatModel(kind: string, modelId: string): boolean {
  return classifyNonChatModel(kind, modelId) === undefined;
}

export function classifyNonChatModel(
  kind: string,
  modelId: string,
): NonChatModelClassification | undefined {
  if (kind === "gemini-api" || kind === "anthropic-api") return undefined;
  const normalized = modelId.trim().toLowerCase();

  if (RERANKING_MODEL.test(normalized)) {
    return {
      category: "reranking",
      detail: "검색 결과 재정렬 모델은 Chat 응답 모델로 사용할 수 없습니다.",
    };
  }
  if (
    EMBEDDING_MODEL.test(normalized) ||
    /(?:^|\/)jina[^/]*omni(?:$|[/_.-])/i.test(normalized)
  ) {
    return {
      category: "embedding",
      detail: "Embedding·검색 모델은 Chat 응답 모델로 사용할 수 없습니다.",
    };
  }
  if (/moderation/i.test(normalized)) {
    return {
      category: "moderation",
      detail: "Moderation 모델은 Chat 응답 모델로 사용할 수 없습니다.",
    };
  }
  if (/(?:whisper|transcri|tts|audio|dall-e|image)/i.test(normalized)) {
    return {
      category: "media-generation",
      detail: "음성·이미지 전용 모델은 현재 Chat adapter에서 지원하지 않습니다.",
    };
  }
  if (/realtime/i.test(normalized)) {
    return {
      category: "realtime",
      detail: "Realtime 전용 모델은 현재 Chat adapter에서 지원하지 않습니다.",
    };
  }
  return undefined;
}
