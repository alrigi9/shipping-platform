'use strict';
// Unit tests for the conversation state machine (session.js).
// No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Session, STAGES } = require('../session');

test('a fresh session misses every field group', () => {
  const s = new Session(123);
  assert.equal(s.stage, STAGES.CHOOSING_ROLE);
  assert.equal(s.isComplete(), false);
  assert.deepEqual(s.missingFields(), [
    'recipientName', 'recipientPhone', 'city', 'district', 'address',
    'senderName', 'senderPhone', 'senderCity', 'senderDistrict', 'senderAddress',
    'itemDescription', 'weightKg', 'orderTotal',
  ]);
  assert.equal(s.nextMissingGroup().key, 'recipient');
});

test('missing fields shrink as fields are filled, group by group', () => {
  const s = new Session(123);
  s.chooseRole('recipient');
  Object.assign(s.fields, {
    senderName: 'محمد', senderPhone: '0550000000', senderCity: 'الرياض', senderCityId: 3,
    senderDistrict: 'النرجس', senderDistrictId: 5, senderAddress: 'شارع الملك فهد 1',
  });
  assert.equal(s.nextMissingGroup().key, 'recipient');
  Object.assign(s.fields, {
    recipientName: 'سارة', recipientPhone: '0551111111', city: 'جدة', cityId: 2108,
    district: 'الروضة', districtId: 9, address: 'شارع التحلية 2',
  });
  assert.equal(s.nextMissingGroup().key, 'shipment');
  Object.assign(s.fields, { itemDescription: 'ملابس', orderTotal: 200, weightKg: 2 });
  assert.equal(s.isComplete(), true);
  assert.equal(s.nextMissingGroup(), null);
});

test('orderBody uses the website field names', () => {
  const s = new Session(123);
  s.chooseRole('recipient');
  Object.assign(s.fields, {
    senderName: 'محمد', senderPhone: '0550000000', senderCity: 'الرياض', senderCityId: 3,
    senderDistrict: 'النرجس', senderDistrictId: 5, senderAddress: 'شارع 1',
    recipientName: 'سارة', recipientPhone: '0551111111', city: 'جدة', cityId: 2108,
    district: 'الروضة', districtId: 9, address: 'شارع 2',
    itemDescription: 'ملابس', orderTotal: 200, weightKg: 2, noOfBox: 1, shipmentType: 'normal',
  });
  const body = s.orderBody();
  assert.equal(body.senderName, 'محمد');
  assert.equal(body.cityId, 2108);
  assert.equal(body.districtId, 9);
  assert.equal(body.weightKg, 2);
  assert.equal(body.payment, undefined); // server forces Prepaid
});

test('summary never contains a price', () => {
  const s = new Session(123);
  s.chooseRole('recipient');
  Object.assign(s.fields, {
    senderName: 'محمد', senderPhone: '0550000000', senderCity: 'الرياض',
    senderDistrict: 'النرجس', senderAddress: 'شارع 1',
    recipientName: 'سارة', recipientPhone: '0551111111', city: 'جدة',
    district: 'الروضة', address: 'شارع 2',
    itemDescription: 'ملابس', orderTotal: 200, weightKg: 2,
  });
  const summary = s.summary();
  assert.match(summary, /محمد/);
  assert.match(summary, /جدة/);
  assert.doesNotMatch(summary, /16\.99|13\.99|ريال.*شحن|سعر الشحن/);
});

test('resetForNewOrder clears everything but keeps the chat id', () => {
  const s = new Session(123);
  s.fields.senderName = 'محمد';
  s.orderId = 'sh0000000001';
  s.stage = STAGES.DONE;
  s.resetForNewOrder();
  assert.equal(s.chatId, 123);
  assert.equal(s.stage, STAGES.CHOOSING_ROLE);
  assert.equal(s.fields.senderName, '');
  assert.equal(s.orderId, null);
});

test('isUntouched is true only for a session nothing has happened in', () => {
  const fresh = new Session(123);
  assert.equal(fresh.isUntouched(), true);
  const typed = new Session(124);
  typed.fields.senderName = 'محمد';
  assert.equal(typed.isUntouched(), false);
  const withHistory = new Session(125);
  withHistory.history.push({ role: 'user', text: 'مرحبا' });
  assert.equal(withHistory.isUntouched(), false);
  const withOrder = new Session(126);
  withOrder.orderId = 'sh1';
  assert.equal(withOrder.isUntouched(), false);
  const reviewing = new Session(127);
  reviewing.stage = STAGES.REVIEW;
  assert.equal(reviewing.isUntouched(), false);
});
