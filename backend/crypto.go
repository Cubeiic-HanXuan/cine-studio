package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
)

const currentKeyVersion = 1

// Keyring encrypts configuration at rest with AES-256-GCM. Key material never
// enters SQLite; it comes from CINE_MASTER_KEY or a 0600 key file.
type Keyring struct {
	aead cipher.AEAD
}

func newKeyring(key []byte) (*Keyring, error) {
	if len(key) != 32 {
		return nil, errors.New("master key 必须为 32 字节")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Keyring{aead: aead}, nil
}

func (k *Keyring) Encrypt(plaintext []byte) (ciphertext, nonce []byte, err error) {
	nonce = make([]byte, k.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, err
	}
	return k.aead.Seal(nil, nonce, plaintext, nil), nonce, nil
}

func (k *Keyring) Decrypt(ciphertext, nonce []byte) ([]byte, error) {
	if len(nonce) != k.aead.NonceSize() {
		return nil, errors.New("配置密文 nonce 长度无效")
	}
	plaintext, err := k.aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, errors.New("配置密文校验失败，master key 可能不匹配")
	}
	return plaintext, nil
}
