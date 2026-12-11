import * as Eth from '../eth-constants.js';

type Profile = {
  address:      Eth.Address,
  image_url:    null | string,
  display_name: null | string,
};

// the profile of an address nothing names
const defaultProfile = (address: Eth.Address) => ({
  address,
  image_url:    null,
  display_name: null,
});

export type { Profile };
export { defaultProfile };
