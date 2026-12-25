import { useCallback, useEffect, useRef, useState } from 'react';

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly 0?: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function mapSpeechError(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return '마이크 권한이 거부되었습니다. 텍스트 스티어링 입력을 사용하세요.';
    case 'audio-capture':
      return '사용 가능한 마이크가 없습니다. 텍스트 입력으로 대체하세요.';
    case 'no-speech':
      return '음성이 감지되지 않았습니다. 다시 누르거나 텍스트로 입력하세요.';
    case 'network':
      return '음성 인식 네트워크 오류입니다. 텍스트 입력으로 방향을 수정하세요.';
    case 'aborted':
      return '';
    default:
      return '음성 인식을 사용할 수 없습니다. 텍스트 입력으로 대체하세요.';
  }
}

export interface UseVoiceSteerOptions {
  lang?: string;
  onFinalTranscript: (transcript: string) => void;
  onInterimTranscript?: (transcript: string) => void;
}

export interface UseVoiceSteerResult {
  isSupported: boolean;
  isListening: boolean;
  interimTranscript: string;
  notice: string | null;
  startListening: () => void;
  stopListening: () => void;
  toggleListening: () => void;
  clearNotice: () => void;
}

export function useVoiceSteer({
  lang = 'ko-KR',
  onFinalTranscript,
  onInterimTranscript,
}: UseVoiceSteerOptions): UseVoiceSteerResult {
  const ctor = getSpeechRecognitionCtor();
  const isSupported = ctor !== null;
  const [isListening, setIsListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [notice, setNotice] = useState<string | null>(
    isSupported ? null : '이 환경에서는 Web Speech API를 지원하지 않습니다. 텍스트 스티어링을 사용하세요.'
  );
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalCallbackRef = useRef(onFinalTranscript);
  const interimCallbackRef = useRef(onInterimTranscript);

  finalCallbackRef.current = onFinalTranscript;
  interimCallbackRef.current = onInterimTranscript;

  const stopListening = useCallback(() => {
    const rec = recognitionRef.current;
    if (!rec) return;
    try {
      rec.stop();
    } catch {
      // Ignore stop errors if already ended.
    }
  }, []);

  const startListening = useCallback(() => {
    const SpeechCtor = getSpeechRecognitionCtor();
    if (!SpeechCtor) {
      setNotice('Web Speech API를 사용할 수 없습니다. 텍스트 스티어링으로 입력하세요.');
      return;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        // Ignore abort error.
      }
      recognitionRef.current = null;
    }

    setNotice(null);
    setInterimTranscript('');

    try {
      const rec = new SpeechCtor();
      rec.lang = lang;
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        setIsListening(true);
      };

      rec.onresult = (event) => {
        let interim = '';
        let finalText = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript?.trim() ?? '';
          if (!text) continue;
          if (result.isFinal) {
            finalText = finalText ? `${finalText} ${text}` : text;
          } else {
            interim = interim ? `${interim} ${text}` : text;
          }
        }
        setInterimTranscript(interim);
        if (interim) interimCallbackRef.current?.(interim);
        if (finalText) {
          setInterimTranscript('');
          finalCallbackRef.current(finalText);
        }
      };

      rec.onerror = (event) => {
        const message = mapSpeechError(event.error);
        if (message) setNotice(message);
        setIsListening(false);
        setInterimTranscript('');
      };

      rec.onend = () => {
        setIsListening(false);
        setInterimTranscript('');
        if (recognitionRef.current === rec) recognitionRef.current = null;
      };

      recognitionRef.current = rec;
      rec.start();
    } catch {
      setIsListening(false);
      setNotice('마이크 음성 인식을 시작할 수 없습니다. 텍스트 입력으로 대체하세요.');
    }
  }, [lang]);

  const toggleListening = useCallback(() => {
    if (isListening) stopListening();
    else startListening();
  }, [isListening, startListening, stopListening]);

  const clearNotice = useCallback(() => setNotice(null), []);

  useEffect(() => {
    return () => {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        try {
          rec.abort();
        } catch {
          // Ignore unmount cleanup error.
        }
      }
    };
  }, []);

  return {
    isSupported,
    isListening,
    interimTranscript,
    notice,
    startListening,
    stopListening,
    toggleListening,
    clearNotice,
  };
}
