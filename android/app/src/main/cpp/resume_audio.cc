// Decode a short private Opus window for alignment. This decoder is independent
// of the Media3 renderer and produces one mono average per millisecond.
#include <jni.h>
#include <memory>
#include <vector>
#include "opus.h"

extern "C" JNIEXPORT jshortArray JNICALL
Java_app_rouen_android_ResumeAlignment_decode(JNIEnv* env, jobject, jobjectArray packets) {
  const int count = env->GetArrayLength(packets);
  if (count < 1 || count > 1500) return nullptr;
  int error;
  std::unique_ptr<OpusDecoder, decltype(&opus_decoder_destroy)> decoder(
      opus_decoder_create(8000, 1, &error), opus_decoder_destroy);
  if (!decoder || error != OPUS_OK) return nullptr;

  std::vector<jshort> samples;
  samples.reserve(count * 20);
  unsigned char packet[1500];
  opus_int16 pcm[160];  // Rouen sends 20 ms packets.
  for (int i = 0; i < count; ++i) {
    auto bytes = static_cast<jbyteArray>(env->GetObjectArrayElement(packets, i));
    if (!bytes) return nullptr;
    const int size = env->GetArrayLength(bytes);
    if (size < 1 || size > 1500) return nullptr;
    env->GetByteArrayRegion(bytes, 0, size, reinterpret_cast<jbyte*>(packet));
    env->DeleteLocalRef(bytes);
    if (env->ExceptionCheck() ||
        opus_decode(decoder.get(), packet, size, pcm, 160, 0) != 160) return nullptr;
    for (int j = 0; j < 160; j += 8) {
      int sum = 0;
      for (int k = 0; k < 8; ++k) sum += pcm[j + k];
      samples.push_back(static_cast<jshort>(sum / 8));
    }
  }
  auto result = env->NewShortArray(samples.size());
  if (result) env->SetShortArrayRegion(result, 0, samples.size(), samples.data());
  return result;
}
