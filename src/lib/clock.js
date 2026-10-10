'use strict';
// Relógio substituível, para os testes poderem simular a passagem do tempo.
let impl = () => new Date();

module.exports = {
  now: () => impl(),
  setClock(fnOrDate) {
    impl = typeof fnOrDate === 'function' ? fnOrDate : () => new Date(fnOrDate);
  },
  resetClock() {
    impl = () => new Date();
  },
};
