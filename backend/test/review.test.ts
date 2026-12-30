import { decideApprove, decideReject } from '../lambda/review';

const SUBMITTED_AT = 1_700_000_000_000;
const UPDATED_AT = 1_699_000_000_000;

const waiting = { status: 'SUBMITTED', submittedAt: SUBMITTED_AT };
const segment = { name: 'Hill', distanceMeters: 1_240, sport: 'ride', updatedAt: UPDATED_AT, deletedAt: null };

const refused = (status: number, reason: string) => ({ kind: 'refuse', status, reason, message: expect.any(String) });

describe('decideApprove', () => {
  const seen = { submittedAt: SUBMITTED_AT, updatedAt: UPDATED_AT, name: 'Hill', distanceMeters: 1_240 };

  it('refuses a missing review with 410', () => {
    expect(decideApprove(undefined, segment, seen)).toEqual(refused(410, 'review_missing'));
  });

  it('refuses another submission with 409, even one already decided', () => {
    expect(decideApprove({ ...waiting, submittedAt: SUBMITTED_AT + 1 }, segment, seen)).toEqual(refused(409, 'submission_changed'));
    expect(decideApprove({ status: 'PUBLIC', submittedAt: SUBMITTED_AT + 1 }, segment, seen)).toEqual(refused(409, 'submission_changed'));
  });

  it('never matches a submittedAt missing on both sides', () => {
    const unseen = { ...seen, submittedAt: undefined as unknown as number };
    expect(decideApprove({ status: 'SUBMITTED' }, segment, unseen)).toEqual(refused(409, 'submission_changed'));
  });

  it('treats an approve already done as done, without reading the segment', () => {
    expect(decideApprove({ ...waiting, status: 'PUBLIC' }, undefined, seen)).toEqual({ kind: 'already_done' });
  });

  it.each(['PRIVATE', 'REJECTED', 'UNPUBLISHED', undefined])('refuses a review that is %s with 409', (status) => {
    expect(decideApprove({ ...waiting, status }, segment, seen)).toEqual(refused(409, 'review_not_waiting'));
  });

  it('refuses a review not waiting before looking for the segment', () => {
    expect(decideApprove({ ...waiting, status: 'PRIVATE' }, undefined, seen)).toEqual(refused(409, 'review_not_waiting'));
  });

  it('refuses a missing segment with 410', () => {
    expect(decideApprove(waiting, undefined, seen)).toEqual(refused(410, 'segment_missing'));
  });

  it('refuses a deleted segment with 409', () => {
    expect(decideApprove(waiting, { ...segment, deletedAt: UPDATED_AT }, seen)).toEqual(refused(409, 'segment_deleted'));
    expect(decideApprove(waiting, { ...segment, deletedAt: 0 }, seen)).toEqual(refused(409, 'segment_deleted'));
    // A delete bumps updatedAt too: deleted is the reason given.
    const deleted = { ...segment, deletedAt: UPDATED_AT + 1, updatedAt: UPDATED_AT + 1 };
    expect(decideApprove(waiting, deleted, seen)).toEqual(refused(409, 'segment_deleted'));
  });

  it('refuses a segment changed since the admin saw it with 409', () => {
    expect(decideApprove(waiting, { ...segment, updatedAt: UPDATED_AT + 1 }, seen)).toEqual(refused(409, 'segment_changed'));
    expect(decideApprove(waiting, { name: 'Hill', distanceMeters: 1_240, deletedAt: null }, seen)).toEqual(refused(409, 'segment_changed'));
  });

  it('refuses a name or length changed with the same updatedAt with 409', () => {
    expect(decideApprove(waiting, { ...segment, name: 'Other' }, seen)).toEqual(refused(409, 'segment_changed'));
    expect(decideApprove(waiting, { ...segment, distanceMeters: 1_241 }, seen)).toEqual(refused(409, 'segment_changed'));
    expect(decideApprove(waiting, { ...segment, name: undefined }, seen)).toEqual(refused(409, 'segment_changed'));
    expect(decideApprove(waiting, { ...segment, distanceMeters: '1240' }, seen)).toEqual(refused(409, 'segment_changed'));
  });

  it('refuses a segment without a sport the public row could copy', () => {
    expect(decideApprove(waiting, { ...segment, sport: undefined }, seen)).toEqual(refused(409, 'segment_changed'));
  });

  it('proceeds when everything is as the admin saw it', () => {
    expect(decideApprove(waiting, segment, seen)).toEqual({ kind: 'proceed' });
    expect(decideApprove(waiting, { name: 'Hill', distanceMeters: 1_240, sport: 'ride', updatedAt: UPDATED_AT }, seen)).toEqual({ kind: 'proceed' });
  });

  describe('compares the cleaned name, as the queue showed it', () => {
    const hidden = { ...segment, name: 'Hi\u202Ell\u200B' };

    it('proceeds when the stored name cleans to the name seen', () => {
      expect(decideApprove(waiting, hidden, seen)).toEqual({ kind: 'proceed' });
    });

    it('refuses the stored name sent back as stored, hidden characters and all', () => {
      expect(decideApprove(waiting, hidden, { ...seen, name: 'Hi\u202Ell\u200B' })).toEqual(refused(409, 'segment_changed'));
    });

    it('refuses a stored name that cleans to nothing', () => {
      expect(decideApprove(waiting, { ...segment, name: '\u200B' }, seen)).toEqual(refused(409, 'segment_changed'));
      expect(decideApprove(waiting, { ...segment, name: '\u200B' }, { ...seen, name: '' })).toEqual(refused(409, 'segment_changed'));
    });
  });
});

describe('decideReject', () => {
  const seen = { submittedAt: SUBMITTED_AT, note: 'Name is an advert' };

  it('refuses a missing review with 410', () => {
    expect(decideReject(undefined, seen)).toEqual(refused(410, 'review_missing'));
  });

  it('refuses another submission with 409', () => {
    expect(decideReject({ ...waiting, submittedAt: SUBMITTED_AT - 1 }, seen)).toEqual(refused(409, 'submission_changed'));
  });

  it('proceeds on a waiting review', () => {
    expect(decideReject(waiting, seen)).toEqual({ kind: 'proceed' });
  });

  it('treats a reject already done with the same note as done', () => {
    expect(decideReject({ ...waiting, status: 'REJECTED', reviewNote: seen.note }, seen)).toEqual({ kind: 'already_done' });
  });

  it('refuses anything else with 409', () => {
    expect(decideReject({ ...waiting, status: 'REJECTED', reviewNote: 'Other' }, seen)).toEqual(refused(409, 'review_not_waiting'));
    expect(decideReject({ ...waiting, status: 'REJECTED' }, seen)).toEqual(refused(409, 'review_not_waiting'));
    for (const status of ['PUBLIC', 'PRIVATE', 'UNPUBLISHED']) {
      expect(decideReject({ ...waiting, status, reviewNote: seen.note }, seen)).toEqual(refused(409, 'review_not_waiting'));
    }
  });
});
