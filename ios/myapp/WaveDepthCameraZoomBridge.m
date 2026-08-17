#import <React/RCTBridgeModule.h>
#import <React/RCTViewManager.h>

@interface RCT_EXTERN_MODULE(WaveDepthCameraZoom, NSObject)

RCT_EXTERN_METHOD(getZoomInfo:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(prepareCapture:(NSString *)selectedLens
                  targetFps:(nonnull NSNumber *)targetFps
                  zoomFactor:(nonnull NSNumber *)zoomFactor
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(startVideoReader:(NSString *)videoUri
                  intervalMs:(nonnull NSNumber *)intervalMs
                  maxDurationSec:(nonnull NSNumber *)maxDurationSec
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(readVideoFrameBatch:(NSString *)sessionId
                  batchSize:(nonnull NSNumber *)batchSize
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(closeVideoReader:(NSString *)sessionId
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end

@interface RCT_EXTERN_MODULE(WaveDepthCaptureViewManager, RCTViewManager)

RCT_EXPORT_VIEW_PROPERTY(zoomFactor, NSNumber)
RCT_EXPORT_VIEW_PROPERTY(maximumDurationSec, NSNumber)
RCT_EXPORT_VIEW_PROPERTY(recordingRequested, BOOL)
RCT_EXPORT_VIEW_PROPERTY(onCameraReady, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onRecordingStarted, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onRecordingFinished, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onCaptureError, RCTBubblingEventBlock)

@end
