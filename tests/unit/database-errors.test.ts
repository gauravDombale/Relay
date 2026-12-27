import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApplicationError } from '@relay/application';
import { translateError } from '@relay/persistence';

test('losing the database is reported as temporary, and keeps its cause for the log', () => {
  const errors = [
    ...['55P03', '57014', '40P01', '25P03', '57P01', '53300', 'ECONNREFUSED', 'EPIPE'].map((code) =>
      Object.assign(new Error('x'), { code }),
    ),
    new Error('timeout exceeded when trying to connect'),
    new Error('Query read timeout'),
    new Error('Connection terminated unexpectedly'),
    new Error('Client has encountered a connection error and is not queryable'),
  ];
  for (const error of errors) {
    const result = translateError(error);
    assert.ok(result instanceof ApplicationError, error.message);
    assert.equal(result.code, 'TEMPORARILY_UNAVAILABLE');
    assert.equal(result.cause, error);
  }
});

test('mistakes in our own code are never disguised as temporary', () => {
  const syntax = Object.assign(new Error('syntax error'), { code: '42601' });
  for (const error of [syntax, new TypeError('x is not a function'), 'text', undefined]) {
    assert.equal(translateError(error), error);
  }
});
