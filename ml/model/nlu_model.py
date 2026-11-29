"""
nlu_model.py

Lightweight Transformer Encoder (~1.5M parameters, <10 MB ONNX) with:
  - Word embedding + averaged FNV-1a character n-gram embedding
  - Positional embedding
  - Attention mask (padding tokens ignored via src_key_padding_mask)
  - Intent classification head (from [CLS] token)
  - BIO entity tagging head (per token)
"""

import torch
import torch.nn as nn


class NLUTransformer(nn.Module):
    def __init__(
        self,
        vocab_size: int,
        char_buckets: int,
        num_intents: int,
        num_entities: int,
        max_len: int = 48,
        d_model: int = 128,
        nhead: int = 4,
        num_layers: int = 3,
        dim_feedforward: int = 256,
        dropout: float = 0.1,
    ):
        super().__init__()
        self.word_emb = nn.Embedding(vocab_size, d_model, padding_idx=0)
        self.char_emb = nn.Embedding(char_buckets, d_model, padding_idx=0)
        self.pos_emb = nn.Embedding(max_len, d_model)
        self.emb_norm = nn.LayerNorm(d_model)
        self.emb_drop = nn.Dropout(dropout)

        encoder_layer = nn.TransformerEncoderLayer(
            d_model=d_model,
            nhead=nhead,
            dim_feedforward=dim_feedforward,
            dropout=dropout,
            activation="gelu",
            batch_first=True,
        )
        self.encoder = nn.TransformerEncoder(encoder_layer, num_layers=num_layers)

        self.intent_head = nn.Sequential(
            nn.Linear(d_model, d_model),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(d_model, num_intents),
        )
        self.entity_head = nn.Sequential(
            nn.Linear(d_model, d_model),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(d_model, num_entities),
        )

    def forward(self, input_ids: torch.Tensor, attention_mask: torch.Tensor, char_ids: torch.Tensor):
        # input_ids: [B, L], attention_mask: [B, L], char_ids: [B, L, S]
        bsz, seq_len = input_ids.shape
        pos_ids = torch.arange(seq_len, device=input_ids.device).unsqueeze(0).expand(bsz, seq_len)

        w_vec = self.word_emb(input_ids)
        # Average non-zero char n-gram embeddings per token
        c_vecs = self.char_emb(char_ids)  # [B, L, S, D]
        c_mask = (char_ids != 0).unsqueeze(-1).float()
        c_sum = (c_vecs * c_mask).sum(dim=2)
        c_cnt = c_mask.sum(dim=2).clamp(min=1.0)
        c_vec = c_sum / c_cnt

        x = self.emb_norm(w_vec + c_vec + self.pos_emb(pos_ids))
        x = self.emb_drop(x)

        # PyTorch TransformerEncoder expects True for positions to IGNORE (padding)
        key_padding_mask = attention_mask == 0
        encoded = self.encoder(x, src_key_padding_mask=key_padding_mask)

        cls_repr = encoded[:, 0, :]
        intent_logits = self.intent_head(cls_repr)
        entity_logits = self.entity_head(encoded)
        return intent_logits, entity_logits

