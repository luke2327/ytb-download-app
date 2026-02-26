import ytdl from "@distube/ytdl-core";
import * as fs from "fs";
import * as path from "path";
import { spawn, spawnSync } from "child_process";

type PlayerClient = "ANDROID" | "WEB" | "WEB_EMBEDDED" | "TV" | "IOS";
type YtdlClientOptions = {
  playerClients: PlayerClient[];
};

const YTDL_CLIENT_FALLBACKS: YtdlClientOptions[] = [
  { playerClients: ["ANDROID"] },
  { playerClients: ["IOS"] },
  { playerClients: ["WEB_EMBEDDED", "ANDROID", "IOS", "TV"] },
];

async function getVideoInfo(url: string) {
  let lastError: unknown;
  for (const options of YTDL_CLIENT_FALLBACKS) {
    try {
      const info = await ytdl.getInfo(url, options);
      if (info.formats && info.formats.length > 0) {
        return { info, options };
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("영상 정보를 가져오지 못했습니다.");
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*]/g, "_").substring(0, 200);
}

function getResolution(qualityLabel?: string | null): number {
  if (!qualityLabel) return 0;
  const match = qualityLabel.match(/(\d+)p/);
  return match ? parseInt(match[1], 10) : 0;
}

function hasFfmpeg(): boolean {
  const result = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return !result.error && result.status === 0;
}

async function mergeWithFfmpeg(videoPath: string, audioPath: string, outputPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      ["-y", "-i", videoPath, "-i", audioPath, "-c", "copy", outputPath],
      { stdio: ["ignore", "ignore", "pipe"] }
    );

    let stderr = "";
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    ffmpeg.on("error", (err) => {
      reject(new Error(`ffmpeg 실행 실패: ${err.message}`));
    });

    ffmpeg.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 병합 실패 (code: ${code})\n${stderr}`));
    });
  });
}

async function downloadStreamToFile(
  url: string,
  format: ytdl.videoFormat,
  clientOptions: YtdlClientOptions,
  outputPath: string
): Promise<void> {
  const stream = ytdl(url, {
    format,
    ...clientOptions,
  });
  const fileStream = fs.createWriteStream(outputPath);
  stream.pipe(fileStream);

  await new Promise<void>((resolve, reject) => {
    fileStream.on("finish", resolve);
    fileStream.on("error", reject);
    stream.on("error", reject);
  });
}

async function downloadVideo(url: string, outputDir: string = "./downloads") {
  try {
    console.log("🔍 영상 정보를 가져오는 중...\n");

    const { info, options: clientOptions } = await getVideoInfo(url);
    const title = info.videoDetails.title;
    const duration = parseInt(info.videoDetails.lengthSeconds);
    const minutes = Math.floor(duration / 60);
    const seconds = duration % 60;

    console.log(`📹 제목: ${title}`);
    console.log(`⏱  길이: ${minutes}분 ${seconds}초`);
    console.log(`👤 채널: ${info.videoDetails.author.name}\n`);

    const progressiveFormats = ytdl
      .filterFormats(info.formats, "videoandaudio")
      .filter((f) => typeof f.url === "string");
    const videoOnlyFormats = ytdl
      .filterFormats(info.formats, "videoonly")
      .filter((f) => typeof f.url === "string");

    if (progressiveFormats.length === 0 && videoOnlyFormats.length === 0) {
      throw new Error("사용 가능한 다운로드 포맷이 없습니다.");
    }

    const allVideoFormats = [...progressiveFormats, ...videoOnlyFormats];
    allVideoFormats.sort((a, b) => {
      const resDiff = getResolution(b.qualityLabel) - getResolution(a.qualityLabel);
      if (resDiff !== 0) return resDiff;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });

    const printed = new Set<string>();
    const displayFormats: ytdl.videoFormat[] = [];
    for (const f of allVideoFormats) {
      const key = `${f.qualityLabel}-${f.container}-${f.hasAudio ? "A" : "V"}`;
      if (!printed.has(key)) {
        printed.add(key);
        displayFormats.push(f);
      }
    }

    console.log("📋 사용 가능한 화질:");
    displayFormats.forEach((f, i) => {
      const size = f.contentLength ? formatBytes(parseInt(f.contentLength, 10)) : "크기 미상";
      const type = f.hasAudio ? "합본" : "영상전용(병합필요)";
      console.log(`  [${i}] ${f.qualityLabel} (${f.container}, ${type}) - ${size}`);
    });

    const ffmpegAvailable = hasFfmpeg();
    // ffmpeg가 없으면 병합이 필요 없는 합본 포맷 우선 선택
    const selected = ffmpegAvailable
      ? allVideoFormats[0]
      : allVideoFormats.find((f) => f.hasAudio) || allVideoFormats[0];
    console.log(`\n✅ 선택된 화질: ${selected.qualityLabel} (${selected.container})\n`);

    // 출력 디렉토리 생성
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const outputExt = selected.hasAudio ? selected.container : "mkv";
    const filename = `${sanitizeFilename(title)}.${outputExt}`;
    const outputPath = path.join(outputDir, filename);

    // 다운로드 시작
    console.log("⬇️  다운로드 시작...");

    if (selected.hasAudio) {
      await downloadStreamToFile(url, selected, clientOptions, outputPath);
    } else {
      if (!ffmpegAvailable) {
        throw new Error(
          "고화질은 영상/오디오 병합이 필요합니다. ffmpeg를 설치하거나, 합본 포맷(보통 360p)으로 다운로드하세요."
        );
      }

      const audioFormats = ytdl
        .filterFormats(info.formats, "audioonly")
        .filter((f) => typeof f.url === "string")
        .sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0));

      const bestAudio = audioFormats[0];
      if (!bestAudio) {
        throw new Error("영상은 찾았지만 병합할 오디오 포맷을 찾지 못했습니다.");
      }

      const tempVideoPath = path.join(outputDir, `${sanitizeFilename(title)}.video.${selected.container}`);
      const tempAudioPath = path.join(outputDir, `${sanitizeFilename(title)}.audio.${bestAudio.container}`);

      console.log(`   영상 스트림 다운로드: ${selected.qualityLabel} (${selected.container})`);
      await downloadStreamToFile(url, selected, clientOptions, tempVideoPath);

      console.log(`   오디오 스트림 다운로드: ${bestAudio.audioBitrate || "?"}kbps (${bestAudio.container})`);
      await downloadStreamToFile(url, bestAudio, clientOptions, tempAudioPath);

      console.log("   ffmpeg로 영상+오디오 병합 중...");
      await mergeWithFfmpeg(tempVideoPath, tempAudioPath, outputPath);

      fs.unlinkSync(tempVideoPath);
      fs.unlinkSync(tempAudioPath);
    }

    console.log(`\n\n✅ 다운로드 완료: ${outputPath}`);
    return outputPath;
  } catch (error) {
    if (error instanceof Error) {
      console.error(`\n❌ 에러: ${error.message}`);
    }
    throw error;
  }
}

// CLI 실행
const args = process.argv.slice(2);
const url = args[0];
const outputDir = args[1] || "./downloads";

if (!url) {
  console.log("사용법: npx ts-node download.ts '<YouTube_URL>' [출력_디렉토리]");
  console.log("예시:  npx ts-node download.ts 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'");
  process.exit(1);
}

downloadVideo(url, outputDir);
