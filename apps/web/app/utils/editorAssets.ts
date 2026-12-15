export type EditorAsset = { id: string; filename: string; media_type: string };
export function supportsImageBlock(file: EditorAsset) {
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
    file.media_type,
  );
}
export function uploadEditorAsset(pageId: string, file: File) {
  const body = new FormData();
  body.append("file", file);
  return $fetch<EditorAsset>(`/api/v1/pages/${pageId}/files`, {
    method: "POST",
    body,
  });
}
