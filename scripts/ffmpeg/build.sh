#!/usr/bin/env bash
# Invoked by build.ps1 in the pinned UCRT64 environment. Sources are verified
# before extraction. This script intentionally never uses system pkg-config files.
set -euo pipefail
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1795132800
umask 022
work=$(cd "$1" && pwd -P)
cmake=$(cygpath -u "$2")
ninja=$(cygpath -m "$3")
sources="$work/src"
prefix="$work/prefix"
prefix_win=$(cygpath -m "$prefix")
jobs=${BUILD_JOBS:-4}
mkdir -p "$prefix" "$work/logs" "$work/build"
{
    gcc -v
    ld --version | sed -n '1p'
    nasm -v
    make --version | sed -n '1p'
    pkg-config --version
    "$cmake" --version
    "$ninja" --version
} > "$work/logs/toolchain-version.txt" 2>&1
export PKG_CONFIG_LIBDIR="$(cygpath -m "$prefix/lib/pkgconfig")"
unset PKG_CONFIG_PATH PKG_CONFIG_SYSROOT_DIR CC CXX CPPFLAGS CFLAGS CXXFLAGS LDFLAGS LIBS MAKEFLAGS MFLAGS

cmake_install() {
    component=$1
    source=$2
    shift 2
    local build="$work/build/$component"
    "$cmake" -S "$(cygpath -m "$source")" -B "$(cygpath -m "$build")" -G Ninja \
        -DCMAKE_MAKE_PROGRAM="$ninja" -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX="$prefix_win" -DCMAKE_PREFIX_PATH="$prefix_win" \
        -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ \
        -DBUILD_SHARED_LIBS=OFF "$@" 2>&1 | tee "$work/logs/$component-configure.log"
    "$cmake" --build "$(cygpath -m "$build")" --parallel "$jobs" 2>&1 | tee "$work/logs/$component-build.log"
    "$cmake" --install "$(cygpath -m "$build")" 2>&1 | tee "$work/logs/$component-install.log"
}

if [[ ${BUILD_PHASE:-all} != ffmpeg && ${BUILD_PHASE:-all} != configure ]]; then
    (
        cd "$sources/zlib-1.3.2"
        ./configure --static --prefix="$prefix_win"
        make -j"$jobs" libz.a
        install -Dm644 libz.a "$prefix/lib/libz.a"
        install -Dm644 zlib.h "$prefix/include/zlib.h"
        install -Dm644 zconf.h "$prefix/include/zconf.h"
        install -Dm644 zlib.pc "$prefix/lib/pkgconfig/zlib.pc"
    ) 2>&1 | tee "$work/logs/zlib-build.log"

    cmake_install freetype "$sources/freetype-VER-2-14-3" \
        -DFT_DISABLE_ZLIB=ON -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_PNG=ON \
        -DFT_DISABLE_HARFBUZZ=ON -DFT_DISABLE_BROTLI=ON

    (
        cd "$sources/x264-31e19f92f00c7003fa115047ce50978bc98c3a0d"
        ./configure --host=x86_64-w64-mingw32 --prefix="$prefix_win" \
            --enable-static --disable-cli --disable-opencl --disable-lsmash \
            --disable-gpac --disable-avs --disable-swscale --disable-lavf --disable-ffms
        make -j"$jobs"
        make install
    ) 2>&1 | tee "$work/logs/x264-build.log"

    make -C "$sources/nv-codec-headers-n13.1.15.0" install PREFIX="$prefix_win"

    python_option=()
    if [[ -n ${4:-} ]]; then python_option+=(-DPython3_EXECUTABLE="$4"); fi
    cmake_install harfbuzz "$sources/harfbuzz-15.2.0" "${python_option[@]}" \
        -DHB_HAVE_FREETYPE=ON -DHB_BUILD_UTILS=OFF -DHB_BUILD_SUBSET=OFF \
        -DHB_BUILD_RASTER=OFF -DHB_BUILD_VECTOR=OFF -DHB_BUILD_GPU=OFF \
        -DCMAKE_CXX_FLAGS=-fno-exceptions
fi
if [[ ${BUILD_PHASE:-all} = libraries ]]; then exit 0; fi

ffsrc="$sources/ffmpeg-9.1"
mkdir -p "$work/build/ffmpeg"
cd "$work/build/ffmpeg"

# Local media only; keep the app's advertised import formats and all graph
# components emitted by FreeCut. Extra native codecs cover common containers.
demuxers=aac,ac3,avi,concat,eac3,flac,gif,image2,image2pipe,image_jpeg_pipe,image_bmp_pipe,image_png_pipe,image_webp_pipe,matroska,mov,mp3,mpegps,mpegts,ogg,wav
muxers=adts,flac,image2,image2pipe,ipod,matroska,mov,mp3,mp4,null,ogg,pcm_f32le,rawvideo,wav,webm
parsers=aac,aac_latm,ac3,av1,flac,h264,hevc,mjpeg,mpegaudio,mpeg4video,mpegvideo,opus,vorbis,vp8,vp9,webp
video=av1,bmp,dnxhd,gif,h263,h264,hevc,mjpeg,mjpegb,mpeg1video,mpeg2video,mpeg4,msmpeg4v1,msmpeg4v2,msmpeg4v3,png,prores,qtrle,rawvideo,theora,tiff,vp8,vp9,webp,wmv1,wmv2,wmv3,wrapped_avframe
pcm=pcm_alaw,pcm_mulaw,pcm_f32be,pcm_f32le,pcm_f64be,pcm_f64le,pcm_s8,pcm_s16be,pcm_s16le,pcm_s24be,pcm_s24le,pcm_s32be,pcm_s32le,pcm_u8,pcm_s16le_planar,pcm_s24le_planar,pcm_bluray,pcm_dvd
audio=aac,aac_latm,ac3,alac,eac3,flac,mp1,mp2,mp3,mp3float,opus,vorbis,wmalossless,wmapro,wmav1,wmav2,adpcm_ima_qt,adpcm_ima_wav,adpcm_ms
encoders=libx264,h264_nvenc,h264_mf,aac,bmp,flac,mjpeg,png,pcm_f32le,pcm_s16le,rawvideo,wrapped_avframe
filters=adelay,aformat,amix,anull,anullsrc,apad,aresample,asetpts,atempo,atrim,color,colorbalance,colorchannelmixer,concat,crop,drawbox,drawtext,eq,fade,format,fps,gblur,hflip,hue,loop,null,overlay,pad,premultiply,scale,setsar,setpts,settb,sine,split,testsrc,testsrc2,tpad,trim,unpremultiply,vignette,volume,xfade,zoompan

"$ffsrc/configure" \
    --target-os=mingw32 --arch=x86_64 --cc=gcc --cxx=g++ --windres=windres \
    --prefix=. --pkg-config-flags=--static \
    --enable-gpl --enable-version3 --enable-static --disable-shared \
    --disable-everything --disable-autodetect --disable-network --disable-pthreads --enable-w32threads \
    --disable-doc --disable-debug --disable-ffplay \
    --enable-libx264 --enable-libfreetype --enable-libharfbuzz --enable-zlib \
    --enable-ffnvcodec --enable-nvenc --enable-mediafoundation \
    --enable-indev=lavfi --enable-protocol=file,pipe \
    --enable-decoder="$video,$audio,$pcm" --enable-encoder="$encoders" \
    --enable-demuxer="$demuxers" --enable-muxer="$muxers" --enable-parser="$parsers" \
    --enable-bsf=aac_adtstoasc,extract_extradata,h264_mp4toannexb,hevc_mp4toannexb,null \
    --enable-filter="$filters" \
    --extra-ldflags='-static -static-libgcc -static-libstdc++' --extra-libs=-lstdc++ \
    2>&1 | tee "$work/logs/ffmpeg-configure.log"
if [[ ${BUILD_PHASE:-all} = configure ]]; then exit 0; fi
make -j"$jobs" ffmpeg.exe ffprobe.exe 2>&1 | tee "$work/logs/ffmpeg-build.log"
strip --strip-unneeded ffmpeg.exe ffprobe.exe
