import * as FileSystem from 'expo-file-system/legacy';

/**
 * Uploads a local file (camera photo, signature, receipt) to a presigned S3 PUT URL.
 *
 * Uses the native binary uploader instead of `fetch(uri).blob()`: on React Native the
 * blob path can silently produce the text "File not found" (14 bytes) when the
 * camera file isn't readable yet, which S3 happily stores and Rekognition then
 * rejects as InvalidImageFormat. Here we verify the file exists and that S3
 * answered 2xx, so a bad upload fails loudly instead of corrupting the photo.
 */
export async function uploadToS3(uploadUrl: string, fileUri: string, contentType = 'image/jpeg'): Promise<void> {
  const info = await FileSystem.getInfoAsync(fileUri);
  if (!info.exists || (typeof info.size === 'number' && info.size < 100)) {
    throw new Error('UPLOAD_FILE_MISSING');
  }
  const res = await FileSystem.uploadAsync(uploadUrl, fileUri, {
    httpMethod: 'PUT',
    uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
    headers: { 'Content-Type': contentType },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`UPLOAD_FAILED_${res.status}`);
  }
}
