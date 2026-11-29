/**
 * useChatApi.ts
 *
 * Client-side communication hook for the Guided Assistant.
 * Connects to:
 *   POST /api/chat          ({ text?: string, action?: Record<string, unknown> })
 *   POST /api/chat/confirm-action
 *
 * Keeps all conversation state strictly in memory (no localStorage).
 */
import { useState, useCallback } from 'react';
import { BACKEND_URL, getAuthToken } from '../../services/supabaseClient';

export interface ChatButtonItem {
  label: string;
  action: Record<string, unknown>;
  variant?: 'primary' | 'secondary' | 'danger';
}

export interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  buttons?: ChatButtonItem[];
  pendingAction?: {
    actionId: string;
    patientName?: string;
    doctorName?: string;
    department?: string;
    date?: string;
    time?: string;
    details?: Record<string, unknown>;
  };
}

export function useChatApi() {
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearMessages = useCallback(() => {
    setMessages([]);
    setError(null);
  }, []);

  const postChat = useCallback(
    async (payload: { text?: string; action?: Record<string, unknown> }, displayLabel: string) => {
      if (!displayLabel || isLoading) return;

      const userMessage: ChatMessageItem = {
        id: `user_${Date.now()}`,
        role: 'user',
        content: displayLabel,
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, userMessage]);
      setIsLoading(true);
      setError(null);

      try {
        const token = await getAuthToken();
        const endpoint = `${BACKEND_URL}/api/chat`;

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });

        if (response.status === 401) {
          throw new Error('Authentication failed. Please verify your login session.');
        }

        if (response.status === 429) {
          throw new Error('Rate limit exceeded. Please wait a moment and try again.');
        }

        if (response.status === 503) {
          throw new Error('The AI Assistant is currently unavailable or disabled by administrator.');
        }

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(errData.error || `Server responded with status ${response.status}`);
        }

        const data = await response.json();

        const assistantMessage: ChatMessageItem = {
          id: `asst_${Date.now()}`,
          role: 'assistant',
          content: data.reply || 'No response received.',
          timestamp: new Date(),
          buttons: Array.isArray(data.buttons) ? data.buttons : undefined,
          pendingAction: data.pendingAction,
        };

        setMessages((prev) => [...prev, assistantMessage]);
      } catch (err: any) {
        console.error('[useChatApi] Error sending request:', err);
        const errMsg = err.message || 'Network error occurred. Please try again.';
        setError(errMsg);

        const errorMessage: ChatMessageItem = {
          id: `err_${Date.now()}`,
          role: 'assistant',
          content: `⚠️ ${errMsg}`,
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, errorMessage]);
      } finally {
        setIsLoading(false);
      }
    },
    [isLoading]
  );

  const sendMessage = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      await postChat({ text: trimmed }, trimmed);
    },
    [postChat]
  );

  const sendAction = useCallback(
    async (action: Record<string, unknown>, label: string) => {
      await postChat({ action }, label);
    },
    [postChat]
  );

  const confirmAction = useCallback(async (actionId: string): Promise<{ success: boolean; message: string }> => {
    try {
      const token = await getAuthToken();
      const endpoint = `${BACKEND_URL}/api/chat/confirm-action`;

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ actionId }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        return {
          success: false,
          message: data.error || `Action failed (${response.status})`,
        };
      }

      // Notify DataContext immediately so Doctor Workbench & Appointments Calendar update live
      if (data.appointment && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('medicore:appointment-booked', { detail: data.appointment }));
      }

      return {
        success: true,
        message: data.message || 'Appointment confirmed successfully!',
      };
    } catch (err: any) {
      return {
        success: false,
        message: err.message || 'Network error confirming action.',
      };
    }
  }, []);

  return {
    messages,
    isLoading,
    error,
    sendMessage,
    sendAction,
    clearMessages,
    confirmAction,
  };
}
